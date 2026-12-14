import { generateText } from "ai";
import { getTenant, withTenantDatabase } from "@puffle/memory";
import { isConsoleChat } from "./chat-scope.ts";
import { setGeneratedChatTitle } from "./console-store.ts";
import { modelForOrg } from "./model-routing.ts";
import { registerShutdownTask } from "./shutdown.ts";
import { isGoalDispatchMarker } from "./goal-dispatch-marker.ts";
import { backgroundTelemetryRuntimeContext } from "./posthog-telemetry-identity.ts";
import { runAfterReply } from "./post-reply.ts";

/**
 * Names a chat after its first exchange, the way codex does: the browser labels
 * a new chat with a snippet of its first message the moment it is sent, and
 * once the first reply lands, the model reads the exchange and writes a title
 * that says what the chat is about rather than how it happened to begin.
 *
 * It runs off the turn's path, once per chat: a slow or failed naming costs
 * nobody a reply, and the snippet stands until something better replaces it.
 * The write is org-scoped through the same tenant database as every other
 * chat-index write, and the model sees only the opening exchange, never a
 * credential or another org's words.
 */

/** Sidebar rows are one line, so a title longer than this is not one. */
const MAX_TITLE_CHARS = 48;

/** How much of each side of the opening exchange the model reads. */
const OPENING_CHAR_BUDGET = 2_000;

/**
 * How many times one chat's naming is attempted. A naming that got nothing
 * usable out of the model leaves the chat nameable, so the next completed reply
 * tries again rather than the first line standing forever, and this is what
 * keeps a provider that is down from being asked once per reply all day.
 */
const MAX_NAMING_ATTEMPTS = 3;

const MAX_TRACKED_SESSIONS = 512;

const PROMPT = [
  "You name chats for a sidebar. Read the opening exchange and answer with the",
  "title alone: three to six plain words that say what the chat is about.",
  "No quotes, no markdown, no trailing punctuation."
].join(" ");

interface TitleState {
  orgId?: string;
  /** The first thing the user said, which is what the chat is named after. */
  opening?: string;
  /** The first reply, so the title reads what the chat turned out to be about. */
  reply?: string;
  /** Set the moment naming starts, so one chat is never named twice. */
  settled: boolean;
  /** Namings already tried, so a model that answers nothing is not asked forever. */
  attempts: number;
}

const sessions = new Map<string, TitleState>();

function stateFor(sessionId: string): TitleState {
  const existing = sessions.get(sessionId);
  if (existing) return existing;
  const state: TitleState = { settled: false, attempts: 0 };
  sessions.set(sessionId, state);
  while (sessions.size > MAX_TRACKED_SESSIONS) {
    const oldest = sessions.keys().next().value;
    if (oldest === undefined || oldest === sessionId) break;
    sessions.delete(oldest);
  }
  return state;
}

export function rememberTitleScope(sessionId: string, orgId: string): void {
  const state = stateFor(sessionId);
  if (state.orgId === undefined) state.orgId = orgId;
}

export function recordOpeningLine(sessionId: string, role: "user" | "assistant", text: string): void {
  const state = stateFor(sessionId);
  if (state.settled) return;
  if (role === "user" && isGoalDispatchMarker(text)) return;
  const trimmed = text.trim();
  if (trimmed.length === 0) return;
  if (role === "user" && state.opening === undefined) state.opening = trimmed.slice(0, OPENING_CHAR_BUDGET);
  if (role === "assistant" && state.reply === undefined) state.reply = trimmed.slice(0, OPENING_CHAR_BUDGET);
}

export function forgetTitle(sessionId: string): void {
  sessions.delete(sessionId);
}

/**
 * Namings whose write has not landed yet. The naming runs off the turn's path,
 * retained by the request host or the long-lived local process. Without host
 * retention on Vercel, settling events keep the bounded wait. Process shutdown
 * drains unfinished work.
 */
const pendingNamings = new Map<string, { task: Promise<void>; retainedByHost: boolean }>();

/**
 * How long a naming stays tracked before it is given up on. A naming that
 * never settles must not wedge the shutdown drain, so the tracked promise
 * settles at this bound even when the naming itself does not.
 */
const NAMING_BOUND_MS = 60_000;

/** Starts naming the chat, at most once, without putting it in the turn's path. */
export function startTitling(
  sessionId: string,
  run: (sessionId: string) => Promise<void> = titleChatFromOpening,
  boundMs = NAMING_BOUND_MS
): void {
  if (pendingNamings.has(sessionId)) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tracked = Promise.race([
    run(sessionId).catch(() => {
      // The snippet stands.
    }),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, boundMs);
    })
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
    pendingNamings.delete(sessionId);
  });
  const pending = { task: tracked, retainedByHost: false };
  pendingNamings.set(sessionId, pending);
  try {
    pending.retainedByHost = runAfterReply(tracked);
  } catch {
    // A host that cannot retain this task keeps the existing bounded wait.
  }
}

/** How long a settling event is willing to hold its step open for the naming. */
const SETTLE_TIMEOUT_MS = 15_000;

function titleSettleTimer(pending: boolean): ((success: boolean) => void) | undefined {
  if (process.env.VERCEL_ENV !== "preview") return undefined;
  const startedAtMs = Date.now();
  const started = performance.now();
  return success => {
    try {
      console.info(JSON.stringify({
        puffle_chat_title_timing: true,
        version: 1,
        stage: "settle",
        pending,
        startedAtMs,
        completedAtMs: Date.now(),
        durationMs: performance.now() - started,
        success
      }));
    } catch {
    }
  };
}

/**
 * Retained naming must not hold the workflow step or the next turn open.
 * When Vercel cannot retain background work, keep the bounded wait so a released
 * runtime does not immediately drop the write.
 */
export async function settleTitle(sessionId: string, timeoutMs = SETTLE_TIMEOUT_MS): Promise<void> {
  const pending = pendingNamings.get(sessionId);
  const complete = titleSettleTimer(pending !== undefined);
  let success = false;
  try {
    if (pending !== undefined && !pending.retainedByHost) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        pending.task,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        })
      ]);
      if (timer !== undefined) clearTimeout(timer);
    }
    success = true;
  } finally {
    complete?.(success);
  }
}

/**
 * Waits for every naming still in flight, for a graceful process shutdown.
 * A naming stays tracked past its session's own settling events, so a write
 * slower than the settle bound still lands before the runtime is released,
 * and every tracked naming settles by its bound, so the drain cannot wedge.
 */
export async function drainTitleWrites(): Promise<void> {
  while (pendingNamings.size > 0) {
    await Promise.allSettled([...pendingNamings.values()].map(pending => pending.task));
  }
}

registerShutdownTask(drainTitleWrites);

/**
 * Names the chat once its first reply is in, after the opening exchange it is
 * named for. Only console chats have a row to name, and a chat is named once:
 * a reply arriving here after the name landed finds the session settled and
 * leaves. A naming the model could not answer is not a name, so it leaves the
 * chat as it found it, snippet and all, for a later reply to name instead of
 * marking the first line as the title the model chose.
 */
export async function titleChatFromOpening(sessionId: string): Promise<void> {
  const state = sessions.get(sessionId);
  if (state === undefined || state.settled) return;
  if (!isConsoleChat(sessionId)) return;
  const { orgId, opening } = state;
  if (orgId === undefined || opening === undefined) return;
  if (state.attempts >= MAX_NAMING_ATTEMPTS) return;
  state.attempts += 1;
  state.settled = true;
  const title = await askModelForTitle(orgId, sessionId, opening, state.reply);
  if (title === null) {
    // Nothing to write, so the chat stays nameable and the next reply retries.
    state.settled = false;
    return;
  }
  sessions.delete(sessionId);
  // Advisory, like the run status: a title that fails to land leaves the
  // snippet standing rather than costing anything else.
  try {
    const tenant = await getTenant(orgId);
    if (tenant === null) return;
    await withTenantDatabase(tenant.postgresUrl, () => setGeneratedChatTitle(orgId, sessionId, title));
  } catch {
    // The snippet stands.
  }
}

async function askModelForTitle(orgId: string, sessionId: string, opening: string, reply: string | undefined): Promise<string | null> {
  try {
    const model = await modelForOrg(orgId);
    const { text } = await generateText({
      model,
      system: PROMPT,
      prompt: `<opening>\nuser: ${opening}\n${reply === undefined ? "" : `assistant: ${reply}\n`}</opening>`,
      maxRetries: 1,
      providerOptions: { openai: { reasoningEffort: "none" } },
      experimental_telemetry: { isEnabled: true, recordInputs: true, recordOutputs: true, functionId: "puffle.chat-title", includeRuntimeContext: { puffle: true, posthog_distinct_id: true } },
      runtimeContext: await backgroundTelemetryRuntimeContext(orgId, sessionId, "chat_title")
    });
    return titleFromModel(text);
  } catch {
    return null;
  }
}

/**
 * Model output is shaped, not trusted. The answer is expected to be the title
 * alone; anything that is not one short plain line, such as a preamble, a
 * markdown block, or the prompt echoed back, is refused so the fallback names
 * the chat instead of a paragraph doing it.
 */
export function titleFromModel(text: string): string | null {
  const line = text.split("\n").map((raw) => raw.trim()).find((raw) => raw.length > 0) ?? "";
  const bare = line
    .replace(/^#+\s*/, "")
    .replace(/^["'`]+/, "")
    .replace(/["'`]+$/, "")
    .replace(/[.,;:!?]+$/, "")
    .replace(/\s+/g, " ")
    .trim();
  if (bare.length === 0 || bare.length > 80 || /[<>]/.test(bare)) return null;
  return bare.length > MAX_TITLE_CHARS ? shorten(bare) : bare;
}

function shorten(text: string): string {
  const head = text.slice(0, MAX_TITLE_CHARS + 1);
  const space = head.lastIndexOf(" ");
  return `${(space > MAX_TITLE_CHARS / 2 ? head.slice(0, space) : head.slice(0, MAX_TITLE_CHARS)).trimEnd()}...`;
}
