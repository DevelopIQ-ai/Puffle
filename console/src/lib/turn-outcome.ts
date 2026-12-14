import { agentErrorMessage } from "./agent-error-message";
import { replyFailureMessage } from "./model-failure-message";
import type { ChatRun } from "./console-api";

interface TurnMessage {
  readonly metadata?: { readonly turnId?: string } | undefined;
}

/**
 * The reason a run recorded for its own end, as one transcript line. Prose the
 * run wrote for people reads as it is; a bare code (MODEL_CALL_FAILED,
 * browser_wake_failed) reads as a sentence rather than staying bare
 * "Run failed." beside a dead turn.
 */
function runErrorLine(error: string): string {
  const modelFailure = replyFailureMessage(error);
  if (modelFailure !== null) return modelFailure;
  const mapped = agentErrorMessage(error, "Run failed.");
  if (mapped !== "Run failed." && mapped !== error) return mapped;
  if (mapped === error && /[^a-zA-Z0-9_]/.test(error)) return error;
  const words = error.toLowerCase().replace(/_/g, " ");
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}.`;
}

/** The notice for a stopped turn. A chat with a status line says how to go on there instead, as Devin does. */
export const STOPPED_NOTICE = "Response interrupted.";

/** What the chat answers for a run that died without a reason anybody recorded. */
export const RUN_FAILED_REPLY = "Puffle couldn't finish that reply. Please try again.";

/**
 * How the transcript ends a turn that did not end in an answer. A run somebody
 * stopped, or one that died, otherwise leaves the question sitting there
 * looking unanswered, or leaves nothing at all when it stopped before its
 * first word. A run that failed is answered as an ordinary reply (`reply`)
 * saying what happened, rather than flagged as an error.
 */
export function turnOutcome(
  messages: readonly TurnMessage[],
  index: number,
  runs: readonly ChatRun[] | undefined
): { readonly text: string; readonly reply: boolean } | null {
  const turnId = messages[index]?.metadata?.turnId;
  if (turnId === undefined || runs === undefined) return null;
  if (messages[index + 1]?.metadata?.turnId === turnId) return null;
  const run = runs.find((candidate) => candidate.id === turnId);
  if (run === undefined) return null;
  if (run.outcome === "empty-delivery") return { text: "No response was produced.", reply: false };
  if (run.status === "stopped") return { text: STOPPED_NOTICE, reply: false };
  if (run.status !== "failed") return null;
  return { text: run.error ? runErrorLine(run.error) : RUN_FAILED_REPLY, reply: true };
}

/** The line the transcript ends a turn on when the turn did not end in an answer. */
export function turnOutcomeNotice(
  messages: readonly TurnMessage[],
  index: number,
  runs: readonly ChatRun[] | undefined
): string | null {
  return turnOutcome(messages, index, runs)?.text ?? null;
}

/**
 * The line under a reply that finished when a later step for it failed. The
 * reply itself stands, so this never uses the "couldn't finish that reply"
 * wording; it names the failure code in words.
 */
export function laterEndingNotice(ending: { readonly code?: string }): string {
  const words = ending.code?.toLowerCase().replace(/_/g, " ").trim();
  return words ? `After this reply finished, a later step failed: ${words}.` : "After this reply finished, a later step failed.";
}
