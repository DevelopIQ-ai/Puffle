import type { EveInteractionPart, EveMessage as NativeMessage, EveMessagePart as NativePart } from "eve/client";

/** Puffle's saved display format is independent of the runtime wire protocol. */
export interface TranscriptMessage extends Omit<NativeMessage, "parts" | "metadata"> {
  readonly metadata?: NativeMessage["metadata"] & { readonly deliveryIds?: readonly string[] };
  readonly parts: readonly TranscriptPart[];
}

export interface TranscriptMessageData {
  readonly messages: readonly TranscriptMessage[];
}

export interface TranscriptAnswer {
  readonly requestId: string;
  readonly optionId?: string;
  readonly text?: string;
}

export interface TranscriptInputRequest {
  readonly requestId: string;
  readonly kind: "tool-approval" | "budget" | "question";
  readonly prompt: string;
  readonly display?: "confirmation" | "select" | "text";
  readonly allowFreeform?: boolean;
  readonly options?: readonly {
    readonly id: string;
    readonly label: string;
    readonly description?: string;
    readonly style?: "danger" | "default" | "primary";
  }[];
}

export interface TranscriptToolMetadata {
  readonly eve?: {
    readonly kind: "tool-call" | "subagent-call" | "remote-agent-call" | "load-skill" | "unknown";
    readonly name: string;
    readonly label?: string;
    readonly inputRequest?: TranscriptInputRequest;
    readonly inputResponse?: TranscriptAnswer;
    readonly inputSubmitted?: true;
  };
}

interface TranscriptApproval {
  readonly id: string;
  readonly approved?: boolean;
  readonly reason?: string;
  readonly isAutomatic?: boolean;
}

interface TranscriptToolBase {
  readonly type: "dynamic-tool";
  readonly toolCallId: string;
  readonly toolName: string;
  readonly stepIndex?: number;
  readonly toolMetadata?: TranscriptToolMetadata;
}

export type TranscriptToolPart = TranscriptToolBase & (
  | { readonly state: "input-streaming"; readonly input: unknown; readonly inputText: string;
      readonly approval?: never; readonly output?: never; readonly errorText?: never }
  | { readonly state: "input-available"; readonly input: unknown;
      readonly approval?: never; readonly output?: never; readonly errorText?: never }
  | { readonly state: "approval-requested"; readonly input: unknown; readonly approval: TranscriptApproval & { readonly approved?: never };
      readonly output?: never; readonly errorText?: never }
  | { readonly state: "approval-responded"; readonly input: unknown; readonly approval: TranscriptApproval;
      readonly output?: never; readonly errorText?: never }
  | { readonly state: "output-available"; readonly input: unknown; readonly output: unknown; readonly partial?: true;
      readonly approval?: TranscriptApproval & { readonly approved: true }; readonly errorText?: never }
  | { readonly state: "output-error"; readonly input: unknown; readonly errorText: string;
      readonly approval?: TranscriptApproval & { readonly approved: true }; readonly output?: never }
  | { readonly state: "output-denied"; readonly input: unknown; readonly approval: TranscriptApproval & { readonly approved: false };
      readonly output?: never; readonly errorText?: never }
);

export interface TranscriptAuthorizationChallenge {
  readonly displayName?: string;
  readonly expiresAt?: string;
  readonly instructions?: string;
  readonly url?: string;
  readonly userCode?: string;
}

export type TranscriptAuthorizationPart = {
  readonly type: "authorization";
  readonly turnId: string;
  readonly stepIndex: number;
  readonly name: string;
  readonly displayName: string;
  readonly description: string;
  readonly attemptId?: string;
  readonly awaitsCallback?: boolean;
  readonly authorization?: TranscriptAuthorizationChallenge;
} & (
  | { readonly state: "required"; readonly outcome?: never; readonly reason?: never }
  | { readonly state: "completed"; readonly outcome: "authorized" | "declined" | "failed" | "timed-out" | "cancelled"; readonly reason?: string }
);

export type TranscriptPart =
  | Exclude<NativePart, { readonly type: "tool" | "interaction" }> & { readonly providerMetadata?: Record<string, unknown> }
  | TranscriptToolPart
  | TranscriptAuthorizationPart
  | EveInteractionPart
  | { readonly type: "step-start" };
