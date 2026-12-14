import type { TranscriptAnswer, TranscriptAuthorizationChallenge, TranscriptAuthorizationPart, TranscriptInputRequest } from "./transcript-message";

/** App-owned historical/display events. Live transport and recovery use native eve facts. */
export interface TranscriptEventMeta {
  readonly at: string;
  readonly id: string;
  readonly deliveryIds?: readonly string[];
  readonly position?: { readonly line: number; readonly index: number };
  readonly projection?: number;
}

interface Turn { readonly turnId: string; readonly sequence: number }
interface Step extends Turn { readonly stepIndex: number }
interface Failure { readonly code: string; readonly message: string; readonly details?: Record<string, unknown>; readonly name?: string }
interface ActionBase { readonly callId: string; readonly input: unknown }
export type TranscriptAction =
  | ActionBase & { readonly kind: "tool-call" | "workflow-tool-call"; readonly toolName: string; readonly workflowId?: string }
  | ActionBase & { readonly kind: "subagent-call"; readonly subagentName: string; readonly name?: string; readonly description?: string; readonly nodeId?: string }
  | ActionBase & { readonly kind: "remote-agent-call"; readonly remoteAgentName: string; readonly name?: string; readonly description?: string; readonly nodeId?: string }
  | { readonly kind: "skill-use"; readonly callId: string; readonly skillName: string };

interface ActionResultBase {
  readonly callId: string;
  readonly output?: unknown;
  readonly isError?: boolean;
  readonly errorName?: string;
}
export type TranscriptActionResult =
  | ActionResultBase & { readonly kind: "tool-result"; readonly toolName: string }
  | ActionResultBase & { readonly kind: "subagent-result"; readonly subagentName: string }
  | ActionResultBase & { readonly kind: "remote-agent-result"; readonly remoteAgentName: string }
  | ActionResultBase & { readonly kind: "skill-result"; readonly skillName: string };

type Presentation = Readonly<Record<string, { readonly label?: string }>>;
type InputRequest = TranscriptInputRequest & { readonly action?: { readonly callId: string; readonly toolName?: string } };
type InputResolution = { readonly requestId: string; readonly kind: InputRequest["kind"];
  readonly outcome: "answered" | "approved" | "cancelled" | "denied" | "ignored" | "invalid";
  readonly response?: TranscriptAnswer };
type Authorization = Step & {
  readonly name: string;
  readonly attemptId?: string;
  readonly description?: string;
  readonly authorization?: TranscriptAuthorizationChallenge;
  readonly awaitsCallback?: boolean;
  readonly grant?: string;
  readonly taskId?: string;
  readonly principalId?: string;
  readonly principal?: { readonly type: "app" | "user"; readonly id?: string; readonly issuer?: string };
};

export interface TranscriptUsage {
  readonly costUsd?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
}

interface TranscriptEventData {
  "session.started": { readonly runtime?: Record<string, unknown>; readonly predecessor?: { readonly sessionId: string } };
  "session.waiting": { readonly continuationToken: string; readonly wait: "next-user-message"; readonly usage?: TranscriptUsage };
  "session.completed": { readonly usage?: TranscriptUsage } | undefined;
  "session.failed": Failure & { readonly sessionId: string; readonly usage?: TranscriptUsage; readonly turnId?: string; readonly sequence?: number };
  "history.imported": Turn & { readonly messages: readonly { readonly id?: string; readonly role: "user" | "assistant"; readonly text: string }[] };
  "turn.started": Turn;
  "turn.waiting": Turn & { readonly on: "input" | "tasks" };
  "turn.completed": Turn;
  "turn.cancelled": Turn;
  "turn.failed": Turn & Failure & { readonly terminal?: boolean; readonly error?: Failure };
  "message.received": Turn & { readonly message: string; readonly source?: Record<string, unknown>; readonly kind?: string;
    readonly parts?: readonly ({ readonly type: "text"; readonly text: string } | {
      readonly type: "file"; readonly filename?: string; readonly mediaType: string; readonly size?: number; readonly url?: string })[] };
  "message.appended": Step & { readonly messageDelta: string };
  "message.completed": Step & { readonly message: string; readonly finishReason: string; readonly partId?: string };
  "reasoning.appended": Step & { readonly reasoningDelta: string };
  "reasoning.completed": Step & { readonly reasoning: string; readonly partId?: string };
  "result.completed": Step & { readonly result: unknown };
  "actions.requested": Step & { readonly actions: readonly TranscriptAction[]; readonly presentation?: Presentation };
  "action.input.appended": Step & { readonly callId: string; readonly toolName: string; readonly inputTextDelta: string };
  "action.partial": Step & { readonly result: Extract<TranscriptActionResult, { readonly kind: "tool-result" }>; readonly presentation?: Presentation };
  "action.result": Step & { readonly result: TranscriptActionResult; readonly status: "completed" | "failed" | "rejected" | "cancelled";
    readonly error?: Failure; readonly presentation?: Presentation };
  "input.requested": Step & { readonly requests: readonly InputRequest[]; readonly callId?: string; readonly taskId?: string };
  "input.resolved": Step & { readonly resolutions: readonly InputResolution[] };
  "approval.candidate": Step & { readonly candidateId: string; readonly requestId: string; readonly responderPrincipalId: string;
    readonly outcome: "pending" | "rejected" | "failed" | "timed-out" | "stale"; readonly reason?: string };
  "approval.settled": Step & { readonly requestId: string; readonly responderPrincipalId: string; readonly outcome: "approved" | "cancelled" };
  "authorization.required": Authorization & { readonly description: string };
  "authorization.completed": Authorization & { readonly outcome: Extract<TranscriptAuthorizationPart, { readonly state: "completed" }>["outcome"];
    readonly reason?: string; readonly retryable?: boolean };
  "agent.started": { readonly callId: string; readonly turnId: string; readonly taskId?: string; readonly name: string;
    readonly sessionId: string; readonly streamPath: string; readonly remote?: { readonly resolverId?: string; readonly url: string } };
  "task.started": { readonly callId: string; readonly taskId: string; readonly turnId: string; readonly name: string; readonly kind: "agent" | "tool" };
  "task.settled": { readonly callId: string; readonly taskId: string; readonly turnId: string; readonly name?: string;
    readonly kind?: "agent" | "tool"; readonly status: "completed" | "failed" | "cancelled"; readonly output?: unknown;
    readonly error?: { readonly message: string }; readonly cancel?: { readonly reason: "task_cancel" | "turn_cancelled" | "turn_ended" } };
  "step.started": Step & { readonly modelId: string };
  "step.completed": Step & { readonly finishReason: string; readonly usage?: TranscriptUsage;
    readonly providerMetadata?: { readonly gateway: { readonly generationId: string } } };
  "step.failed": Step & Failure;
  "context.cleared": Turn & { readonly sessionId: string };
  "compaction.requested": Step & { readonly sessionId: string; readonly modelId: string; readonly usageInputTokens: number | null };
  "compaction.completed": Step & { readonly sessionId: string; readonly modelId: string };
}

export type TranscriptEvent = {
  [T in keyof TranscriptEventData]: { readonly type: T; readonly data: TranscriptEventData[T]; readonly meta: TranscriptEventMeta }
}[keyof TranscriptEventData];

export type TranscriptReducerEvent = TranscriptEvent;

export interface TranscriptReducer<T> {
  initial(): T;
  reduce(data: T, event: TranscriptReducerEvent): T;
}

export type TranscriptCancelResult = { readonly status: "accepted" | "no_active_turn" };
