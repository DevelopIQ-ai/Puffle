import type { SessionAuthContext } from "eve/context";
import { defineHook, type HookContext } from "eve/hooks";
import { runInBackgroundLane } from "@puffle/memory";
import { localOrgFallbackEnabled, memberId } from "../lib/org";
import { isAutomationPrincipal } from "../lib/automation-run-auth";
import { createPostReplyTracker } from "../lib/post-reply.ts";
import { extractMemoryFromTurn } from "../lib/memory-extractor";
import {
  archiveTurn,
  type ArchiveOutcome,
  type ArchiveTurnOptions,
  forgetArchive,
  recordArchiveLine,
  rememberArchiveScope
} from "../lib/transcript-archive";
import { consoleEnvironment } from "../lib/console-store";
import { consoleChatOriginFromAuth } from "../lib/chat-origin";
import { parseAutomationDefinitionResult } from "../lib/automation-message";
import { isRuntimeAuthoredMessage } from "../lib/message-provenance";
import { sessionFailureProjection, transcriptSessionEvents, type TranscriptSessionEvent } from "../lib/transcript-session-events.ts";
import { recoverTerminalTranscriptHistory } from "../lib/transcript-projection-recovery.ts";
import {
  drainTranscriptTurnProjections,
  flushTranscriptTurnProjections,
  eventTurnId,
  forgetTranscriptTurnProjections,
  recordTranscriptProjectionEvent,
  rememberTranscriptProjectionScope,
  transcriptTurnWithoutSavedProgress
} from "../lib/transcript-turn-projection";

const postReply = createPostReplyTracker();
export const runAfterReply = postReply.runAfterReply;
const pendingReleases = postReply.pendingReleases;
const PROGRESS_EVENTS = new Set(["message.received", "message.completed", "result.completed",
  "actions.requested", "action.result", "task.started", "task.settled", "input.requested", "input.resolved", "approval.settled"]);

/**
 * How a progress event's transcript write runs. Eve publishes nothing else
 * while a hook awaits, and reasoning ends the moment an answer's first words
 * arrive, so awaiting its write would hold the reply until it was written.
 */
export function progressFlush(type: string): "await" | "background" | undefined {
  if (PROGRESS_EVENTS.has(type)) return "await";
  return type === "reasoning.completed" ? "background" : undefined;
}

/**
 * Archives the finished turn, then, once it is durably in the transcript,
 * hands it to the memory extractor. Returns the archive outcome so the caller
 * can tell whether there is a written turn to extract from.
 */
export async function projectCompletedTurn(
  sessionId: string,
  event: { data: { turnId: string; sequence: number }; meta: { at: string } },
  projector: (sessionId: string, turnId: string, options: ArchiveTurnOptions) => Promise<ArchiveOutcome | void> = archiveTurn,
  beforeProject?: () => void
): Promise<ArchiveOutcome | null> {
  const eventAt = new Date(event.meta.at);
  if (Number.isNaN(eventAt.getTime())) throw new Error("turn.completed carried an invalid event time");
  beforeProject?.();
  try {
    const outcome = await projector(sessionId, event.data.turnId, {
      sequence: event.data.sequence,
      eventAt
    });
    return isArchiveOutcome(outcome) ? outcome : null;
  } catch {
    // Eve has already recorded and delivered this completed turn. Rejection at
    // this boundary replays the model step, duplicating output and provider
    // work. archiveTurn records a safe retryable projection row before it
    // throws, so acknowledge the turn and let source-stream repair own retry.
    console.error("memory-projection: completed turn deferred (projection_failed)");
    return null;
  }
}

function isArchiveOutcome(value: ArchiveOutcome | void): value is ArchiveOutcome {
  return value !== undefined && typeof value.status === "string";
}

/**
 * The turn is archived; now read it back and write down what mattered. Only a
 * turn that landed as a transcript is extracted from, so the extractor never
 * reads the in-flight buffer. Failed extraction of an archived turn leaves a
 * durable obligation for a later turn or the nightly memory sweep.
 */
export async function extractCompletedTurn(
  orgId: string,
  sessionId: string,
  turnId: string,
  archived: ArchiveOutcome | null,
  speaker: string | null,
  extract: typeof extractMemoryFromTurn = extractMemoryFromTurn
): Promise<void> {
  if (archived?.status !== "written") return;
  await extract(orgId, sessionId, turnId, { speaker });
}

/**
 * The member who spoke this turn, keyed the way their own rows are, or null
 * when the turn came from nobody verified. The session opener is not the
 * speaker in a shared Slack thread, so this reads `auth.current`, never the
 * initiator.
 */
export function turnSpeaker(ctx: HookSessionContext): string | null {
  const current = ctx.session.auth.current;
  if (current === null || current === undefined) return null;
  const clerkUserId = current.attributes.clerkUserId;
  return memberId({ principalId: current.principalId, ...(typeof clerkUserId === "string" ? { clerkUserId } : {}) });
}

/**
 * Gives a completed display turn every bounded in-process retry before raw
 * stream repair becomes necessary, and makes an exhausted retry visible.
 */
export async function persistTerminalTurnProjection(
  sessionId: string,
  drain: (sessionId: string) => Promise<{ pending: number }> = drainTranscriptTurnProjections,
  report: (message: string, details: { readonly pending: number }) => void = console.error
): Promise<{ pending: number }> {
  const result = await drain(sessionId);
  if (result.pending > 0) {
    report("terminal turn projection remained pending after bounded retries", {
      pending: result.pending
    });
  }
  return result;
}

async function persistTerminalEvent(ctx: HookSessionContext, event: Parameters<typeof recordTranscriptProjectionEvent>[1]): Promise<void> {
  if (!rememberProjectionScope(ctx)) return;
  const recorded = recordTranscriptProjectionEvent(ctx.session.id, event);
  const { pending } = await persistTerminalTurnProjection(ctx.session.id);
  const turnId = eventTurnId(typeof event.data === "object" && event.data !== null ? event.data as Record<string, unknown> : undefined);
  // A turn another process started with nothing saved for it can only be rebuilt from the stream.
  const unsaved = turnId !== undefined && transcriptTurnWithoutSavedProgress(ctx.session.id, turnId);
  if (!recorded || pending > 0 || unsaved) {
    const orgId = verifiedOrg(ctx);
    const sequence = typeof event.data === "object" && event.data !== null && "sequence" in event.data
      ? event.data.sequence : undefined;
    if (orgId !== null) runAfterReply(recoverTerminalTranscriptHistory({
      orgId, environment: consoleEnvironment(), chatSessionId: ctx.session.id,
      ...(typeof sequence === "number" && Number.isSafeInteger(sequence) && sequence >= 0
        ? { terminalSequence: sequence } : {})
    }));
  }
}

/**
 * Watches the session's durable event stream, projects each finished turn
 * into the searchable transcript archive, and then runs the memory extractor
 * over it.
 *
 * Hooks observe events after eve has recorded them, which is exactly the right
 * place for this: the reply is already on its way to the person, while the
 * workflow still owns the returned promise. `turn.completed` starts the
 * independent archive and compact display writes and returns without waiting
 * for them, so the session is free for the next message while the writes land
 * (`runAfterReply` keeps them alive). Each writer is serialized per session
 * and idempotent, so a following turn cannot overtake its earlier write. The
 * display write drains first and independently: memory work cannot leave a
 * completed answer dependent on replaying Eve's raw stream after a restart.
 *
 * A session with no verified org writes nothing outside local development,
 * where there is one org and no tenant to confuse it with.
 */
const transcriptHandlers: Record<string, (event: TranscriptSessionEvent, ctx: HookContext) => void | Promise<void>> = {
    "*": async (_event, ctx) => {
      const orgId = verifiedOrg(ctx);
      if (orgId === null) return;
      rememberArchiveScope(ctx.session.id, orgId);
      if (!consoleTranscriptProjectionEligible(ctx)) return;
      rememberTranscriptProjectionScope(ctx.session.id, orgId, consoleEnvironment(), ctx.session);
      if (
        _event.type !== "turn.completed"
        && _event.type !== "turn.failed"
        && _event.type !== "turn.cancelled"
        && _event.type !== "session.failed"
      ) {
        // Persist compact boundaries, not token deltas. Await under Eve's hook
        // ownership so a parked or long-running tool does not lose its prompt.
        const flush = progressFlush(_event.type);
        recordTranscriptProjectionEvent(ctx.session.id, _event);
        if (flush === "await") await flushTranscriptTurnProjections(ctx.session.id);
        else if (flush === "background") runAfterReply(flushTranscriptTurnProjections(ctx.session.id));
      }
    },
    "message.received": (event, ctx) => {
      if (isRuntimeAuthoredMessage(event.data)) return;
      // Post-completion events carry turnId "" with only a sequence to name
      // the continuation turn, the same mapping the canonical projection uses.
      recordArchiveLine(ctx.session.id, eventTurnId(event.data) ?? "", "user", event.data.message ?? "");
    },
    "message.completed": (event, ctx) => {
      const message = event.data.message ?? "";
      recordArchiveLine(ctx.session.id, eventTurnId(event.data) ?? "", "assistant", message);
    },
    "result.completed": (event, ctx) => {
      const result = parseAutomationDefinitionResult(event.data.result);
      if (result !== null) recordArchiveLine(ctx.session.id, eventTurnId(event.data) ?? "", "assistant", result.finalOutput);
    },
    "turn.completed": (event, ctx) => {
      const speaker = turnSpeaker(ctx);
      runAfterReply(persistTerminalEvent(ctx, event));
      const turnId = eventTurnId(event.data);
      // A completion that names no turn cannot be attributed to a stored one.
      if (turnId === undefined) return;
      runAfterReply(runInBackgroundLane(() =>
        projectCompletedTurn(
          ctx.session.id,
          { ...event, data: { ...event.data, turnId } },
          archiveTurn
        ).then(async (archived) => {
          const orgId = verifiedOrg(ctx);
          if (orgId !== null) await extractCompletedTurn(orgId, ctx.session.id, turnId, archived, speaker);
        })
      ));
    },
    "turn.failed": async (event, ctx) => {
      await persistTerminalEvent(ctx, event);
    },
    "turn.cancelled": async (event, ctx) => {
      await persistTerminalEvent(ctx, event);
    },
};

export default defineHook({
  events: {
    "*": async (event, ctx) => {
      for (const projected of transcriptSessionEvents(event, { view: ctx.view, now: ctx.now, position: ctx.position, turn: ctx.session.turn })) {
        await transcriptHandlers["*"]!(projected, ctx);
        await transcriptHandlers[projected.type]?.(projected, ctx);
      }
    },
    "session.ended": async (event, ctx) => {
      const failure = sessionFailureProjection(event.data, ctx);
      if (failure !== undefined && rememberProjectionScope(ctx)) recordTranscriptProjectionEvent(ctx.session.id, failure);
      const promise = closeSession(ctx.session.id);
      pendingReleases.push(promise);
      try {
        await promise;
      } finally {
        const index = pendingReleases.indexOf(promise);
        if (index >= 0) pendingReleases.splice(index, 1);
      }
    }
  }
});

/** Drains the session's pending writes, then releases live state. */
async function closeSession(sessionId: string): Promise<void> {
  await Promise.allSettled(pendingReleases);
  const projection = await drainTranscriptTurnProjections(sessionId);
  forgetArchive(sessionId);
  if (projection.pending === 0) forgetTranscriptTurnProjections(sessionId);
}

interface HookSessionContext {
  readonly session: {
    readonly id: string;
    readonly auth: {
      readonly current?: SessionAuthContext | null;
      readonly initiator?: SessionAuthContext | null;
    };
  };
}

/** Whether this verified session is projected into the console transcript. */
export function consoleTranscriptProjectionEligible(ctx: HookSessionContext): boolean {
  const current = ctx.session.auth.current;
  const initiator = ctx.session.auth.initiator ?? current;
  if (isAutomationPrincipal(initiator)) return true;
  if (current !== null && current !== undefined) return consoleChatOriginFromAuth(current) !== null;
  return consoleChatOriginFromAuth(initiator)?.channel === "web";
}

function verifiedOrg(ctx: HookSessionContext): string | null {
  const principal = ctx.session.auth.initiator ?? ctx.session.auth.current;
  const verified = principal?.attributes?.orgId;
  return typeof verified === "string" && verified.length > 0
    ? verified
    : localOrgFallbackEnabled()
      ? "org-zero"
      : null;
}

function rememberProjectionScope(ctx: HookSessionContext): boolean {
  if (!consoleTranscriptProjectionEligible(ctx)) return false;
  const orgId = verifiedOrg(ctx);
  if (orgId === null) return false;
  rememberTranscriptProjectionScope(ctx.session.id, orgId, consoleEnvironment(), ctx.session);
  return true;
}
