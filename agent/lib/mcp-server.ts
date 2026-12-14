import { z } from "zod";
import { withoutOpenUiBlocks } from "./openui-reply.ts";
import { connectionActionDisplay, connectionRecoveryDisplays } from "./connection-card-display.ts";
import { toolActivityInput } from "./tool-activity.ts";

/**
 * Puffle's MCP tools: another assistant talks to Puffle through the same chats
 * a person sees in the console. This file speaks MCP's JSON-RPC over HTTP and
 * reads chat state from Eve's event stream; the channel supplies the verified
 * caller and the session operations, so nothing here picks a tenant.
 */

export const MCP_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const;
const MAX_BODY = 256 * 1024;
// Most MCP apps give up on a call after about 60 seconds. Longer waits rely on
// the app keeping the call open, helped by progress notifications, and stay
// inside the server function's 300 second limit.
const MAX_WAIT_SECONDS = 240;
const PROGRESS_INTERVAL_MS = 15_000;
const DEFAULT_WAIT_SECONDS = 45;
const HISTORY_EVENTS = 4000;
const MAX_TURNS = 20;
const MAX_TEXT = 20_000;
/** The latest reply is the answer the app asked for, so it is returned whole up to a much larger bound than history. */
const MAX_REPLY = 200_000;
const MAX_ACTIVITY = 15;
const MAX_DONE = 100;
const OWNERSHIP_WAIT_MS = 10_000;
const STOP_WAIT_MS = 5_000;
/** How long Stop waits to learn where the chat's events end before cancelling anyway. */
const STOP_HISTORY_WAIT_MS = 2_000;
/** How long a sent message may take to start its turn: until then a read would still show the previous reply. */
const TURN_START_WAIT_MS = 15_000;

export interface McpChatEvent { readonly type: string; readonly data?: unknown }

export interface McpChatSession {
  readonly id: string;
  send(message: string, options: { auth: unknown }): Promise<unknown>;
  respond(responses: readonly McpInputResponse[], options: { auth: unknown }): Promise<unknown>;
  cancel(): Promise<unknown>;
  getEventStream(options?: { startIndex?: number }): Promise<ReadableStream<McpChatEvent>>;
  getStreamTailIndex(): Promise<number>;
  /** Says how many recent turns this handle's reads need, before its first read. Infinity reads the whole chat. */
  limitHistory?(turns: number): void;
  /** True when this handle's events begin after the chat's first turn. */
  historyTruncated?(): boolean;
}

export interface McpInputResponse { requestId: string; optionId?: string; text?: string }

export interface McpChatSummary {
  readonly id: string;
  readonly title: string | null;
  readonly status: string;
  readonly updatedAt: string;
  readonly lastMessagePreview: string | null;
  readonly ownerId: string | null;
  readonly origin: { readonly channel: string; readonly label: string | null };
}

export interface McpServerDependencies {
  /** Starts a new MCP chat for the verified caller with its first message. */
  startChat(message: string): Promise<McpChatSession>;
  /** Attaches to an existing session; ownership is checked separately. */
  attach(sessionId: string): McpChatSession;
  /** Adds what the caller said to the chat's preview and search text, which no browser replay writes for an MCP chat. */
  noteMessage?(chatId: string, message: string): Promise<void>;
  /** How often a streamed call reports progress; tests shorten it. */
  progressIntervalMs?: number;
  /** The caller's own chat, or null when it is someone else's or missing. */
  ownChat(sessionId: string): Promise<McpChatSummary | null>;
  listChats(options: { search: string | null; limit: number }): Promise<McpChatSummary[]>;
  /** Verified auth for turns this caller starts or answers. */
  readonly auth: unknown;
  chatUrl(sessionId: string): string;
  /** The only browser origin allowed to call; other assistants call from servers. */
  readonly origin: string;
  /** The caller's current model and the choices they could switch to. */
  models?(): Promise<unknown>;
  /** Selects the caller's model for their chats in this workspace. */
  selectModel?(model: string): Promise<unknown>;
  /** A file or image a tool call in the caller's chat saved, or null. */
  readFile?(chatId: string, turnId: string, callId: string): Promise<{ bytes: Uint8Array; mediaType: string; filename?: string } | null>;
  /** The caller's ready accounts now, so a Connect card finished in Puffle stops asking. */
  connectedAccounts?(): Promise<ConnectionNeed[]>;
}

const CHAT_ID = z.string().regex(/^[a-zA-Z0-9_:-]{1,128}$/, "chat_id is not a Puffle chat id");
const WAIT = z.number().int().min(0).max(MAX_WAIT_SECONDS).optional();

const sendInput = z.strictObject({ message: z.string().min(1).max(MAX_TEXT), chat_id: CHAT_ID.optional(), wait_seconds: WAIT });
const readInput = z.strictObject({ chat_id: CHAT_ID, wait_seconds: WAIT, older_turns: z.number().int().min(0).optional() });
const listInput = z.strictObject({ search: z.string().max(200).optional(), limit: z.number().int().min(1).max(100).optional() });
const answerInput = z.strictObject({
  chat_id: CHAT_ID,
  answers: z.array(z.strictObject({
    request_id: z.string().min(1).max(256),
    option_id: z.string().max(256).optional(),
    text: z.string().max(MAX_TEXT).optional()
  })).min(1).max(64),
  wait_seconds: WAIT
});
const stopInput = z.strictObject({ chat_id: CHAT_ID });
const modelInput = z.strictObject({ model: z.string().min(1).max(256).optional() });
const fileInput = z.strictObject({ chat_id: CHAT_ID, file_id: z.string().regex(/^[A-Za-z0-9_.:-]{1,300}\/[A-Za-z0-9_.:-]{1,300}$/, "file_id is not a file from read_chat"), format: z.enum(["base64"]).optional() });
const MAX_FILE_BYTES = 5 * 1024 * 1024;

const waitSchema = { type: "integer", minimum: 0, maximum: MAX_WAIT_SECONDS, description: `Seconds to wait for Puffle to finish before returning (default ${DEFAULT_WAIT_SECONDS}). Most apps give up on a call after about 60 seconds, so only wait longer than 50 if yours keeps the call open: when the call carries a progressToken, Puffle sends a progress notification every 15 seconds while it waits. If Puffle is still working, call read_chat later.` };
const chatIdSchema = { type: "string", description: "The chat_id returned by send_message or list_chats." };

export const MCP_TOOLS = [
  {
    name: "send_message",
    title: "Message Puffle",
    description: "Send Puffle a message, as the signed-in person in their workspace, and get its reply. Puffle can use the workspace's memory, connected apps, files, browser and automations, so ask it to do real work. Omit chat_id to start a new chat; pass a chat_id to continue a chat this app started. Like the Puffle console, a message to a chat Puffle is still working on waits for that work to finish first; if it does not finish within wait_seconds the message is not sent (sent false); otherwise previous_reply holds the reply to the work it waited for. Returns status completed with the reply, working (call read_chat to keep waiting), needs_input (Puffle asked a question or wants approval: use answer), needs_authorization (the person must open the link), or failed.",
    inputSchema: {
      type: "object",
      properties: { message: { type: "string", description: "What to tell or ask Puffle." }, chat_id: chatIdSchema, wait_seconds: waitSchema },
      required: ["message"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
  },
  {
    name: "read_chat",
    title: "Read a Puffle chat",
    description: `Read a chat's recent messages and current status, optionally waiting for Puffle to finish. Works on any of the person's chats, including ones started in the Puffle console or Slack. messages and files cover ${String(MAX_TURNS)} turns; when older_turns_remain is true, call again with older_turns set to next_older_turns for the turns before them.`,
    inputSchema: { type: "object", properties: {
      chat_id: chatIdSchema,
      wait_seconds: { ...waitSchema, description: "Seconds to wait for a running turn to finish (default 0)." },
      older_turns: { type: "integer", minimum: 0, description: "Skip this many of the newest turns in messages and files, to page back through a long chat (default 0). status and reply are always the latest." }
    }, required: ["chat_id"], additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: "list_chats",
    title: "List Puffle chats",
    description: "List the person's recent Puffle chats, newest first, including ones from the console and Slack. Only chats this kind of app started can be continued with send_message. status is the last one Puffle recorded (working, waiting, finished or failed); a waiting chat needs an answer, an approval or a sign-in, and read_chat gives its current state.",
    inputSchema: { type: "object", properties: { search: { type: "string", description: "Only chats whose title or messages contain this text." }, limit: { type: "integer", minimum: 1, maximum: 100, description: "Default 20." } }, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: "answer",
    title: "Answer Puffle",
    description: "Answer the questions or approvals Puffle is waiting on in a chat (status needs_input). Give one answer per pending request_id: option_id for a listed choice, text for a written answer. Only approve what the person asked for.",
    inputSchema: {
      type: "object",
      properties: {
        chat_id: chatIdSchema,
        answers: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            properties: { request_id: { type: "string" }, option_id: { type: "string" }, text: { type: "string" } },
            required: ["request_id"],
            additionalProperties: false
          }
        },
        wait_seconds: waitSchema
      },
      required: ["chat_id", "answers"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
  },
  {
    name: "model",
    title: "Puffle's model",
    description: "Without model: the person's current Puffle model and the models they can choose. With model (an id from that list): switch their model for their chats in this workspace, from Puffle's next step.",
    inputSchema: { type: "object", properties: { model: { type: "string", description: "Model id to switch to. Omit to list." } }, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: "read_file",
    title: "Read a file from a chat",
    description: "Read an image, screenshot or delivered file listed in read_chat's files (by file_id). Images come back as images; text files as text; other files as an embedded resource with base64 bytes, which an app that only shows its uri can fetch with resources/read. With format base64, any file comes back as its base64 bytes in plain text, for apps that cannot open an embedded resource.",
    inputSchema: { type: "object", properties: { chat_id: chatIdSchema, file_id: { type: "string", description: "A file_id from read_chat's files." }, format: { type: "string", enum: ["base64"], description: "Return the file's bytes as base64 text instead, for a zip or other file the app cannot open as a resource." } }, required: ["chat_id", "file_id"], additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
  },
  {
    name: "stop",
    title: "Stop Puffle",
    description: "Stop what Puffle is doing in a chat this app started.",
    inputSchema: { type: "object", properties: { chat_id: chatIdSchema }, required: ["chat_id"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }
  }
] as const;

const INSTRUCTIONS = "Puffle is an AI coworker with this workspace's memory, connected apps and automations. Use send_message to give it tasks or ask it questions, read_chat to follow a chat, and answer when it asks something. Puffle acts as the person who approved this app.";

class ToolError extends Error {}

/** A tool result that carries its own MCP content blocks. */
class McpContent {
  constructor(readonly content: Record<string, unknown>[], readonly structured: Record<string, unknown>) {}
}

interface Action { callId: string; turnId: string | null; tool: string; input: unknown; status: "running" | "completed" | "failed" | "cancelled"; task?: boolean; file?: { filename: string; mediaType: string }; error?: string }
/** `notes` are what Puffle says before a tool call ("Opening the page."); `assistant` is what it says when it is done. */
interface Turn { turnId: string; user: string[]; assistant: string[]; notes: string[]; actions: Action[]; status: "working" | "completed" | "failed" | "cancelled"; error?: string }

/** The first line of what a failed call said, which is what the model read too. */
function failureSummary(result: Record<string, unknown>): string | undefined {
  const output = (typeof result.output === "object" && result.output !== null ? result.output : {}) as { error?: unknown; output?: unknown };
  const raw = typeof result.output === "string" ? result.output
    : typeof result.error === "string" ? result.error
    : typeof output.error === "string" ? output.error
    : typeof output.output === "string" ? output.output
    : undefined;
  const line = raw?.trim().split("\n", 1)[0]?.trim();
  return line === undefined || line.length === 0 ? undefined : line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

/** A turn that ended took its unfinished calls with it. */
function settleRunning(turn: Turn, status: "cancelled" | "failed"): void {
  for (const action of turn.actions) if (action.status === "running") action.status = status;
}

/** An account a Connect card is for. A card without a scope came from a request that named only the service. */
export interface ConnectionNeed { service: string; scope?: "personal" | "workspace"; accountId?: string }

/**
 * Accounts a call left a Connect card for (`needed`), and the account it showed is ready (`ready`),
 * read the way the console decides to show a card. Only a connection result proves an account is ready.
 */
function connectCards(tool: string, input: unknown, output: unknown): { needed: ConnectionNeed[]; ready?: ConnectionNeed } {
  if (tool === "run") return { needed: connectionRecoveryDisplays(output).map(({ service, scope, accountId }) => ({ service, scope, ...(accountId === undefined ? {} : { accountId }) })) };
  if (tool !== "workspace") return { needed: [] };
  const shown = connectionActionDisplay(output);
  if (shown !== undefined) {
    const account: ConnectionNeed = { service: shown.service, scope: shown.scope, ...(shown.accountId === undefined ? {} : { accountId: shown.accountId }) };
    return shown.status === "connected" ? { needed: [], ready: account } : { needed: [account] };
  }
  const value = (typeof input === "object" && input !== null ? input : {}) as Record<string, unknown>;
  // A refused or failed connect (permission denied, registration failed) left no card to click.
  const result = (typeof output === "object" && output !== null ? output : {}) as Record<string, unknown>;
  const failed = result.ok === false || result.failed === true || result.error !== undefined;
  return value.action === "connection_connect" && typeof value.integration === "string" && !failed ? { needed: [{ service: value.integration }] } : { needed: [] };
}

/** A ready account settles a card for the same service and scope, unless the card named a different account. */
function settledBy(need: ConnectionNeed, ready: ConnectionNeed): boolean {
  return need.service === ready.service
    && (need.scope === undefined || need.scope === ready.scope)
    && (need.accountId === undefined || need.accountId === ready.accountId);
}

const sameNeed = (a: ConnectionNeed, b: ConnectionNeed) => a.service === b.service && a.scope === b.scope && a.accountId === b.accountId;

/** Folds a chat's events into its turns and what it is waiting on. */
export class McpChatState {
  readonly turns: Turn[] = [];
  /** Whether the read began after the chat's first event, so turns before these exist. */
  startedPartWay = false;
  readonly pending = new Map<string, Record<string, unknown>>();
  /** Sign-ins a call is parked on; the turn continues by itself once the person finishes. */
  authorizations: { name: string; displayName?: string; url?: string }[] = [];
  /** Whether Puffle was still working once the read caught up with the chat's events so far. */
  busyWhenCaughtUp: boolean | undefined;
  /** Accounts the latest turn left a Connect card for, which only the person can finish in Puffle. */
  connections: ConnectionNeed[] = [];
  readonly actions = new Map<string, Action>();
  /** Answered requests Eve has not resolved yet: Puffle still has work to do. */
  private readonly answeredOpen = new Set<string>();
  private readonly byId = new Map<string, Turn>();
  private turnsAfterStart = 0;

  /** answered: requests this caller just answered, which stay pending until Eve resolves them. */
  constructor(private readonly answered: ReadonlySet<string> = new Set()) {}

  apply(event: McpChatEvent): void {
    const data = (event.data ?? {}) as Record<string, unknown>;
    const turnId = typeof data.turnId === "string" ? data.turnId : null;
    const turn = () => {
      if (turnId === null) return this.turns.at(-1);
      let found = this.byId.get(turnId);
      if (found === undefined) {
        found = { turnId, user: [], assistant: [], notes: [], actions: [], status: "working" };
        this.byId.set(turnId, found);
        this.turns.push(found);
        this.turnsAfterStart += 1;
      }
      return found;
    };
    switch (event.type) {
      case "turn.started": turn(); this.authorizations = []; this.connections = []; break;
      case "message.received": if (typeof data.message === "string" && data.message.length > 0) turn()?.user.push(data.message); break;
      case "message.completed":
        if (typeof data.message === "string" && data.message.trim().length > 0) (data.finishReason === "tool-calls" ? turn()?.notes : turn()?.assistant)?.push(data.message);
        break;
      case "actions.requested":
        for (const raw of Array.isArray(data.actions) ? data.actions as Record<string, unknown>[] : []) {
          const tool = typeof raw.toolName === "string" ? raw.toolName : typeof raw.name === "string" ? raw.name : null;
          if (typeof raw.callId !== "string" || tool === null || this.actions.has(raw.callId)) continue;
          const action: Action = { callId: raw.callId, turnId: turn()?.turnId ?? null, tool, input: raw.input, status: "running" };
          this.actions.set(action.callId, action);
          turn()?.actions.push(action);
        }
        break;
      case "action.result": {
        const result = (data.result ?? {}) as Record<string, unknown>;
        const action = typeof result.callId === "string" ? this.actions.get(result.callId) : undefined;
        // A sub-agent's first result only says it started; task.settled finishes the call.
        if (typeof result.output === "string" && result.output.startsWith("Started task ")) { if (action !== undefined) action.task = true; break; }
        // A parked run hands off to the same call made again, which shows the approval card.
        if (action !== undefined && (result.output as { parked?: unknown } | null)?.parked === true) {
          this.actions.delete(action.callId);
          const owner = this.turns.find((candidate) => candidate.turnId === action.turnId);
          if (owner !== undefined) owner.actions = owner.actions.filter((candidate) => candidate !== action);
          break;
        }
        if (action !== undefined && action.task !== true) action.status = data.status === "failed" || result.isError === true || (result.output as { failed?: unknown } | null)?.failed === true ? "failed" : "completed";
        if (action?.status === "failed") action.error = failureSummary(result);
        if (action !== undefined && action.status === "completed") action.file = savedFile(action.tool, result.output);
        // A failed run can still carry connectionRecovery, which is the Connect card it left.
        if (action?.status === "completed" || (action?.status === "failed" && action.tool === "run")) {
          const cards = connectCards(action.tool, action.input, result.output);
          const { ready } = cards;
          if (ready !== undefined) this.connections = this.connections.filter((need) => !settledBy(need, ready));
          for (const need of cards.needed) if (!this.connections.some((known) => sameNeed(known, need))) this.connections.push(need);
        }
        break;
      }
      case "task.started": {
        const action = typeof data.callId === "string" ? this.actions.get(data.callId) : undefined;
        if (action !== undefined) action.task = true;
        break;
      }
      case "task.settled": {
        const action = typeof data.callId === "string" ? this.actions.get(data.callId) : undefined;
        if (action !== undefined && (data.status === "completed" || data.status === "failed" || data.status === "cancelled")) action.status = data.status;
        const failure = (data.error as { message?: unknown } | undefined)?.message;
        if (action?.status === "failed" && typeof failure === "string") action.error = failureSummary({ error: failure });
        break;
      }
      case "input.requested":
        for (const request of Array.isArray(data.requests) ? data.requests as Record<string, unknown>[] : []) {
          if (typeof request.requestId !== "string") continue;
          if (this.answered.has(request.requestId)) this.answeredOpen.add(request.requestId);
          else this.pending.set(request.requestId, request);
        }
        turn();
        break;
      case "input.resolved":
        for (const resolution of Array.isArray(data.resolutions) ? data.resolutions as Record<string, unknown>[] : []) {
          if (typeof resolution.requestId === "string") { this.pending.delete(resolution.requestId); this.answeredOpen.delete(resolution.requestId); }
        }
        break;
      case "authorization.required": {
        const challenge = (data.authorization ?? {}) as Record<string, unknown>;
        this.authorizations.push({
          name: typeof data.name === "string" ? data.name : "connection",
          displayName: typeof challenge.displayName === "string" ? challenge.displayName
            : typeof data.displayName === "string" ? data.displayName : undefined,
          ...(typeof challenge.url === "string" ? { url: challenge.url } : {})
        });
        turn();
        break;
      }
      case "authorization.completed": this.authorizations = []; break;
      case "turn.completed": { const t = turn(); if (t) t.status = "completed"; break; }
      case "turn.cancelled": { const t = turn(); if (t) { t.status = "cancelled"; settleRunning(t, "cancelled"); } this.pending.clear(); this.answeredOpen.clear(); break; }
      case "turn.failed": {
        const t = turn();
        if (t) { t.status = "failed"; settleRunning(t, "failed"); t.error = typeof data.message === "string" ? data.message : "Puffle could not finish this turn."; }
        this.pending.clear();
        this.answeredOpen.clear();
        break;
      }
    }
  }

  status(): "idle" | "working" | "completed" | "failed" | "cancelled" | "needs_input" | "needs_authorization" {
    const last = this.turns.at(-1);
    if (last === undefined) return "idle";
    // A question can outlive its turn: the turn ends and waits for the answer.
    if (this.pending.size > 0) return "needs_input";
    if (this.answeredOpen.size > 0) return "working";
    if (last.status === "completed" && this.connections.length > 0) return "needs_authorization";
    if (last.status !== "working") return last.status;
    if (this.authorizations.length > 0) return "needs_authorization";
    return "working";
  }

  /** Puffle has stopped working on the latest turn this read saw begin. */
  /** Whether a turn began in the events this read saw. */
  get sawTurnStart(): boolean { return this.turnsAfterStart > 0; }

  settled(requireNewTurn: boolean): boolean {
    if (requireNewTurn && this.turnsAfterStart === 0) return false;
    return this.status() !== "working";
  }
}

/**
 * The last events, widened until they hold the starts
 * of the last `wanted` turns: a long streamed reply is thousands of events and
 * would otherwise push earlier turns' prompts, files and status out of the window.
 */
async function recentEvents(session: McpChatSession, back: number, tail: number, wanted: number): Promise<{ start: number; events: McpChatEvent[] }> {
  const segments: McpChatEvent[][] = [];
  let turns = 0;
  // Each pass reads only the events before the last pass and keeps them, so no event is read twice.
  for (let window = back, end = tail + 1; ; end = tail + 1 - window, window *= 2) {
    const start = Math.max(0, tail + 1 - window);
    const segment: McpChatEvent[] = [];
    const reader = (await session.getEventStream({ startIndex: start })).getReader();
    try {
      for (let index = start; index < end; index += 1) {
        const next = await reader.read();
        if (next.done) break;
        segment.push(next.value);
        if (next.value.type === "turn.started") turns += 1;
      }
    } finally {
      void reader.cancel().catch(() => undefined);
    }
    segments.unshift(segment);
    if (start === 0 || turns > wanted) return { start, events: segments.flat() };
  }
}

/**
 * Reads a chat's events from startIndex (negative counts back from the end).
 * With a wait it keeps reading live events until Puffle settles, but never
 * settles before reaching settleAfter, the first event this call caused.
 */
/**
 * Eve turns a response to a request it no longer holds into a new message, so a
 * late "cancel" would reach Puffle as an instruction. Eve cannot refuse one, so
 * the check repeats until no event landed while it ran, which leaves only the
 * moment between the last read and the send. Returns the first index the answer causes.
 */
async function requireOpenRequests(session: McpChatSession, requestIds: readonly string[]): Promise<number> {
  for (let attempt = 0; ; attempt += 1) {
    const tail = await session.getStreamTailIndex();
    const open = (await readChat(session, { startIndex: -HISTORY_EVENTS, waitMs: 0, requireNewTurn: false })).pending;
    const closed = requestIds.filter((id) => !open.has(id));
    if (closed.length > 0) throw new ToolError(`Puffle is not waiting on ${closed.join(", ")}: it was already answered or is no longer open, so nothing was sent. Call read_chat for what it is waiting on now.`);
    const now = await session.getStreamTailIndex();
    if (now === tail || attempt >= 4) return now + 1;
  }
}

async function readChat(session: McpChatSession, options: { startIndex: number; waitMs: number; requireNewTurn: boolean; settleAfter?: number; answered?: ReadonlySet<string>; olderTurns?: number }): Promise<McpChatState> {
  const state = new McpChatState(options.answered);
  const waitUntil = Date.now() + options.waitMs;
  // A message just sent is read at least until its turn starts, so no later read mistakes the previous reply for its answer.
  const deadline = Math.max(waitUntil, options.requireNewTurn ? Date.now() + TURN_START_WAIT_MS : 0);
  const started = () => !options.requireNewTurn || state.sawTurnStart;
  if (options.startIndex < 0) session.limitHistory?.(MAX_TURNS + (options.olderTurns ?? 0));
  const tail = await session.getStreamTailIndex();
  const recent = options.startIndex < 0 ? await recentEvents(session, -options.startIndex, tail, MAX_TURNS + (options.olderTurns ?? 0)) : undefined;
  const start = recent?.start ?? options.startIndex;
  state.startedPartWay = start > 0 || session.historyTruncated?.() === true;
  const available = Math.max(0, tail + 1 - start);
  for (const event of recent?.events ?? []) state.apply(event);
  let read = recent?.events.length ?? 0;
  if (read >= available) state.busyWhenCaughtUp = state.status() === "working";
  if (read >= available && options.waitMs <= 0 && started()) return state;
  const stream = await session.getEventStream({ startIndex: start + read });
  const reader = stream.getReader();
  try {
    for (;;) {
      const caughtUp = read >= available;
      if (caughtUp) state.busyWhenCaughtUp ??= state.status() === "working";
      const sawOwnEvents = options.settleAfter === undefined || start + read > options.settleAfter;
      if (caughtUp && started() && (Date.now() >= waitUntil || (sawOwnEvents && state.settled(options.requireNewTurn)))) break;
      const until = started() ? waitUntil : deadline;
      const remaining = caughtUp ? until - Date.now() : Math.max(until - Date.now(), 10_000);
      if (remaining <= 0) break;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const next = await Promise.race([
        reader.read(),
        new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), remaining); })
      ]);
      clearTimeout(timer);
      if (next === null || next.done) break;
      read += 1;
      state.apply(next.value);
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
  return state;
}

function clip(text: string, max = MAX_TEXT): string {
  return text.length > max ? `${text.slice(0, max)}\n[truncated]` : text;
}

/** Tools that save what they show or deliver under their own call. */
function savedFile(tool: string, output: unknown): { filename: string; mediaType: string } | undefined {
  const value = (typeof output === "object" && output !== null ? output : {}) as Record<string, unknown>;
  const shot = browserShot(tool, value);
  if (shot !== undefined) {
    const artifact = (typeof value.artifact === "object" && value.artifact !== null ? value.artifact : {}) as Record<string, unknown>;
    return { filename: typeof artifact.filename === "string" ? artifact.filename : `screenshot.${shot.mediaType === "image/png" ? "png" : "jpg"}`, mediaType: shot.mediaType };
  }
  if (value.ok === false) return undefined;
  if ((tool === "show_image" || tool === "deliver_file") && typeof value.filename === "string" && typeof value.mediaType === "string") {
    return { filename: value.filename, mediaType: value.mediaType === "application/octet-stream" ? imageTypeOfName(value.filename) ?? value.mediaType : value.mediaType };
  }
  if (tool === "computer" && typeof value.screenshotBase64 === "string") return { filename: "screenshot.jpg", mediaType: typeof value.mediaType === "string" ? value.mediaType : "image/jpeg" };
  return undefined;
}

/** The browser returns its screenshot as evidence, which the console draws under the turn. */
function browserShot(tool: string, output: Record<string, unknown>): { base64: string; mediaType: string } | undefined {
  if (tool !== "browser" || typeof output.screenshot !== "object" || output.screenshot === null) return undefined;
  const { base64, mediaType } = output.screenshot as Record<string, unknown>;
  return typeof base64 === "string" && base64.length > 0 && typeof mediaType === "string" && mediaType.startsWith("image/") ? { base64, mediaType } : undefined;
}

/** A screenshot or shown image whose saved copy is missing is still in its call's own result. */
/**
 * Text comes back as text even when it was saved under a generic type, such as
 * a .b64 or .log file delivered as application/octet-stream: many apps cannot
 * open a resource blob. Only strict UTF-8 without control characters counts.
 */
const IMAGE_BY_EXTENSION: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

/** deliver_file saves images under a generic type; the app should still get an image. */
function imageTypeOfName(filename: string): string | undefined {
  const dot = filename.lastIndexOf(".");
  return dot === -1 ? undefined : IMAGE_BY_EXTENSION[filename.slice(dot + 1).toLowerCase()];
}

function imageTypeOfBytes(bytes: Uint8Array): string | undefined {
  const starts = (...prefix: number[]) => prefix.every((byte, index) => bytes[index] === byte);
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (starts(0xff, 0xd8, 0xff)) return "image/jpeg";
  if (starts(0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (starts(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return "image/webp";
  return undefined;
}

function textual(file: { bytes: Uint8Array; mediaType: string }): boolean {
  if (file.mediaType.startsWith("text/") || file.mediaType === "application/json") return true;
  if (file.mediaType !== "application/octet-stream" || file.bytes.byteLength === 0) return false;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(file.bytes);
  } catch {
    return false;
  }
  return !/[\u0000-\u0008\u000b\u000e-\u001f\u007f]/.test(text);
}

async function screenshotFromEvents(session: McpChatSession, callId: string): Promise<{ bytes: Uint8Array; mediaType: string; filename: string } | null> {
  // The file may belong to any turn the caller paged back to, so this search covers the whole chat.
  session.limitHistory?.(Number.POSITIVE_INFINITY);
  const tail = await session.getStreamTailIndex();
  if (tail < 0) return null;
  const reader = (await session.getEventStream({ startIndex: 0 })).getReader();
  try {
    for (let index = 0; index <= tail; index += 1) {
      const next = await reader.read();
      if (next.done) break;
      if (next.value.type !== "action.result") continue;
      const result = ((next.value.data as Record<string, unknown> | undefined)?.result ?? {}) as Record<string, unknown>;
      if (result.callId !== callId) continue;
      const output = (typeof result.output === "object" && result.output !== null ? result.output : {}) as Record<string, unknown>;
      const mediaType = typeof output.mediaType === "string" ? output.mediaType : "image/jpeg";
      const shot = browserShot(typeof result.toolName === "string" ? result.toolName : "", output);
      if (shot !== undefined) return { bytes: Buffer.from(shot.base64, "base64"), mediaType: shot.mediaType, filename: savedFile("browser", output)?.filename ?? "screenshot.png" };
      if (typeof output.screenshotBase64 === "string") return { bytes: Buffer.from(output.screenshotBase64, "base64"), mediaType, filename: "screenshot.jpg" };
      // show_image keeps its bytes in the result when image storage is off.
      if (typeof output.imageBase64 === "string") return { bytes: Buffer.from(output.imageBase64, "base64"), mediaType, filename: typeof output.filename === "string" ? output.filename : callId };
      return null;
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
  return null;
}

/** Console interface blocks would reach the app as raw markup. */
const plainReply = (parts: string[], max = MAX_TEXT) => clip(withoutOpenUiBlocks(parts.join("\n\n")), max);

/** The turn's answer, or until there is one, its latest progress note. */
const replyParts = (turn: Turn | undefined): string[] => turn === undefined ? [] : turn.assistant.length > 0 ? turn.assistant : turn.notes.slice(-1);

/** The same redacted summary the console shows for a tool call, never raw arguments. */
function actionDetails(tool: unknown, input: unknown): { details?: Record<string, string> } {
  const details = typeof tool === "string" ? toolActivityInput(tool, input) : undefined;
  // Which accounts a call used helps the chat clear repair cards; it is not part of the summary.
  if (details !== undefined) delete details.connections;
  return details === undefined || Object.keys(details).length === 0 ? {} : { details };
}

/** A Connect card is finished in Puffle, outside the chat's events, so ask which accounts are ready now. */
async function settleConnections(state: McpChatState, deps: McpServerDependencies): Promise<void> {
  if (state.connections.length === 0 || deps.connectedAccounts === undefined) return;
  const ready = await deps.connectedAccounts().catch(() => [] as ConnectionNeed[]);
  state.connections = state.connections.filter((need) => !ready.some((account) => settledBy(need, account)));
}

/** Every computer screenshot is screenshot.jpg, so number repeats for an app that saves them by name. */
function uniqueName(used: Set<string>, filename: string): string {
  const dot = filename.lastIndexOf(".");
  let name = filename;
  for (let count = 2; used.has(name); count += 1) {
    name = dot <= 0 ? `${filename}-${String(count)}` : `${filename.slice(0, dot)}-${String(count)}${filename.slice(dot)}`;
  }
  used.add(name);
  return name;
}

function describeActions(actions: readonly Action[]) {
  return actions.map((action) => ({
    tool: action.tool, status: action.status, ...actionDetails(action.tool, action.input), ...(action.error !== undefined ? { error: action.error } : {})
  }));
}

function turnActivity(turn: Turn | undefined) {
  return describeActions((turn?.actions ?? []).slice(-MAX_ACTIVITY));
}

/** Every step a turn finished, so a stop late in a long turn still reports an early push. */
function finishedWork(turn: Turn | undefined) {
  const finished = (turn?.actions ?? []).filter((action) => action.status === "completed");
  return {
    ...(finished.length > 0 ? { done: describeActions(finished.slice(-MAX_DONE)) } : {}),
    ...(finished.length > MAX_DONE ? { done_omitted: finished.length - MAX_DONE } : {})
  };
}

async function chatResult(chatId: string, state: McpChatState, deps: McpServerDependencies, history: boolean, sent = false, olderTurns = 0) {
  const end = Math.max(0, state.turns.length - olderTurns);
  const page = state.turns.slice(Math.max(0, end - MAX_TURNS), end);
  const olderRemain = end > MAX_TURNS || (state.startedPartWay && end > 0);
  await settleConnections(state, deps);
  // A message just sent is being worked on even before its turn's first event arrives.
  const status = sent && state.status() === "idle" ? "working" : state.status();
  const last = state.turns.at(-1);
  const reply = replyParts(last).length > 0 ? plainReply(replyParts(last), MAX_REPLY) : undefined;
  const questions = [...state.pending.values()].map((request) => ({
    request_id: request.requestId,
    kind: request.kind,
    prompt: approvalPrompt(state, request),
    ...(Array.isArray(request.options) ? { options: (request.options as { id: string; label: string; description?: string }[]).map(({ id, label, description }) => ({ id, label, ...(description ? { description } : {}) })) } : {}),
    ...(request.allowFreeform === true || request.display === "text" ? { accepts_text: true } : {}),
    ...(typeof request.action === "object" && request.action !== null ? approvalAction(state, request.action as Record<string, unknown>) : {})
  }));
  const seen = new Set<string>();
  const files = page.flatMap((turn) => turn.actions).flatMap((action) => action.file && action.turnId
    ? [{ file_id: `${action.turnId}/${action.callId}`, filename: uniqueName(seen, action.file.filename), media_type: action.file.mediaType }] : []);
  const activity = turnActivity(last);
  return {
    chat_id: chatId,
    url: deps.chatUrl(chatId),
    status,
    ...(reply === undefined || status === "failed" ? {} : { reply }),
    ...(status === "failed" && last?.error ? { error: last.error } : {}),
    ...(questions.length > 0 ? { questions } : {}),
    ...(state.authorizations.length > 0 || (status === "needs_authorization" && state.connections.length > 0) ? { authorizations: [
      // Eve's text points at the console's card, which an MCP app cannot show, so link the chat when there is no sign-in link.
      ...state.authorizations.map(({ name, displayName, url }) => ({
        name: displayName ?? name,
        description: `Puffle is waiting for ${displayName ?? name} to be connected. ${url === undefined ? "Open the chat in Puffle and finish connecting it on the card." : "Open the link to sign in."} Puffle continues on its own once it is connected.`,
        url: url ?? deps.chatUrl(chatId)
      })),
      ...(status === "needs_authorization" ? state.connections.map((need) => ({ name: need.service, description: `Puffle needs ${connectionLabel(need)} connected. Open the chat in Puffle, click Connect and sign in, then continue the chat.`, url: deps.chatUrl(chatId) })) : [])
    ] } : {}),
    // A stopped turn often has no reply, so what it already did, such as a push, is only in its activity.
    ...(activity.length > 0 && (history || status === "working" || status === "cancelled") ? { activity } : {}),
    ...(files.length > 0 ? { files } : {}),
    ...(history ? {
      messages: page.flatMap((turn) => [
        ...turn.user.map((text) => ({ role: "user", text: clip(text) })),
        ...(replyParts(turn).length > 0 ? [{ role: "puffle", text: plainReply(replyParts(turn)) }] : [])
      ]),
      ...(olderRemain ? { older_turns_remain: true, next_older_turns: olderTurns + page.length } : {})
    } : {}),
    ...(status === "working" ? { next: "Puffle is still working. Call read_chat with wait_seconds to get the reply." }
      : status === "needs_authorization" ? { next: state.authorizations.length > 0
        ? "After the person connects, call read_chat with wait_seconds to get the reply."
        : "After the person connects, send a message in this chat to continue." }
      : {})
  };
}

/** The console records runs as running, waiting, done or failed; read_chat says working and finished states by name. */
function listedStatus(status: string): string {
  return status === "running" ? "working" : status === "done" ? "finished" : status;
}

/** Which account a sign-in is for, when the card named one. */
function connectionLabel(need: ConnectionNeed): string {
  const account = need.accountId === undefined ? "" : ` (${need.accountId.replace(/^(user|org)\./u, "")})`;
  return need.scope === "personal" ? `your ${need.service} account${account}`
    : need.scope === "workspace" ? `the workspace ${need.service} account${account}` : need.service;
}

/** Eve's approval prompt names only the tool ("Approve Run?"), so add what it would run. */
function approvalPrompt(state: McpChatState, request: Record<string, unknown>): unknown {
  if (request.kind !== "tool-approval" || typeof request.action !== "object" || request.action === null) return request.prompt;
  const { details } = approvalAction(state, request.action as Record<string, unknown>);
  if (details === undefined || typeof request.prompt !== "string" || !/^Approve \w+\?$/u.test(request.prompt)) return request.prompt;
  return `${request.prompt.slice(0, -1)}: ${Object.values(details).join(" \u00b7 ")}?`;
}

/** What an approval would run, so the app does not approve blind. */
function approvalAction(state: McpChatState, action: Record<string, unknown>) {
  const requested = typeof action.callId === "string" ? state.actions.get(action.callId) : undefined;
  const tool = action.toolName ?? requested?.tool;
  return { tool, ...actionDetails(tool, action.input ?? requested?.input) };
}

/** A new chat is registered when its first turn starts, a moment after startChat returns. */
async function untilOwned(deps: McpServerDependencies, chatId: string): Promise<void> {
  const deadline = Date.now() + OWNERSHIP_WAIT_MS;
  while (await deps.ownChat(chatId) === null && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 250));
}

async function continuable(deps: McpServerDependencies, chatId: string): Promise<McpChatSession> {
  const chat = await deps.ownChat(chatId);
  if (chat === null) throw new ToolError("No chat with that chat_id belongs to you in this workspace.");
  if (chat.origin.channel !== "mcp") throw new ToolError("That chat was started outside this app. You can read it, but continue it in Puffle itself.");
  return deps.attach(chatId);
}

const seconds = (value: number | undefined, fallback: number) => (value ?? fallback) * 1000;

/** Search text is a convenience: failing to write it must not fail a message that was sent. */
async function noteMessage(deps: McpServerDependencies, chatId: string, message: string): Promise<void> {
  await deps.noteMessage?.(chatId, message).catch((cause: unknown) => {
    console.error("mcp chat search text write failed", { error: cause instanceof Error ? cause.message : String(cause) });
  });
}

const fileUri = (deps: McpServerDependencies, chatId: string, fileId: string) => `${deps.chatUrl(chatId)}#${encodeURIComponent(fileId)}`;

/** A delivered file or image in the caller's own chat, by the file_id read_chat listed. */
async function chatFile(deps: McpServerDependencies, chatId: string, fileId: string) {
  if (await deps.ownChat(chatId) === null) throw new ToolError("No chat with that chat_id belongs to you in this workspace.");
  const [turnId, callId] = fileId.split("/") as [string, string];
  const file = (deps.readFile === undefined ? null : await deps.readFile(chatId, turnId, callId))
    ?? await screenshotFromEvents(deps.attach(chatId), callId);
  if (file === null) throw new ToolError("That file is not in this chat, or it is no longer stored.");
  if (file.bytes.byteLength > MAX_FILE_BYTES) throw new ToolError("That file is too large to return here. Open the chat in Puffle to download it.");
  const mediaType = file.mediaType === "application/octet-stream" ? imageTypeOfBytes(file.bytes) ?? file.mediaType : file.mediaType;
  return { file, name: file.filename ?? callId, mediaType, data: Buffer.from(file.bytes).toString("base64") };
}

/** Apps that only show a resource's link fetch its bytes with resources/read, using the uri read_file returned. */
async function readResource(uri: string, deps: McpServerDependencies): Promise<Record<string, unknown>> {
  const hash = uri.indexOf("#");
  const page = hash < 0 ? "" : uri.slice(0, hash);
  let chatId = "";
  let fileId = "";
  try {
    chatId = decodeURIComponent(page.slice(page.lastIndexOf("/") + 1));
    fileId = decodeURIComponent(uri.slice(hash + 1));
  } catch { /* not one of ours */ }
  if (hash < 0 || !CHAT_ID.safeParse(chatId).success || !fileInput.shape.file_id.safeParse(fileId).success || fileUri(deps, chatId, fileId) !== uri) {
    throw new RpcError(-32002, "Resource not found");
  }
  try {
    const { file, mediaType, data } = await chatFile(deps, chatId, fileId);
    return textual(file) && !mediaType.startsWith("image/") ? { uri, mimeType: mediaType, text: Buffer.from(file.bytes).toString("utf8") } : { uri, mimeType: mediaType, blob: data };
  } catch (cause) {
    if (cause instanceof ToolError) throw new RpcError(-32002, cause.message);
    throw cause;
  }
}

export async function callMcpTool(name: string, args: unknown, deps: McpServerDependencies): Promise<unknown> {
  switch (name) {
    case "send_message": {
      const input = sendInput.parse(args ?? {});
      if (input.chat_id === undefined) {
        const session = await deps.startChat(input.message);
        await untilOwned(deps, session.id);
        await noteMessage(deps, session.id, input.message);
        return chatResult(session.id, await readChat(session, { startIndex: 0, waitMs: seconds(input.wait_seconds, DEFAULT_WAIT_SECONDS), requireNewTurn: true }), deps, false, true);
      }
      const session = await continuable(deps, input.chat_id);
      const waitMs = seconds(input.wait_seconds, DEFAULT_WAIT_SECONDS);
      const began = Date.now();
      // Like the console's queue, a message sent while Puffle works waits for that turn instead of cutting into it.
      const previous = await readChat(session, { startIndex: -HISTORY_EVENTS, waitMs, requireNewTurn: false });
      if (previous.status() === "working") {
        return { ...await chatResult(session.id, previous, deps, false), sent: false, next: "Puffle is still working on the previous message, so this one was not sent. Call read_chat with wait_seconds until it finishes, then send it again, or call stop first." };
      }
      const last = previous.busyWhenCaughtUp === true ? previous.turns.at(-1) : undefined;
      const earlier = replyParts(last).length > 0 ? plainReply(replyParts(last), MAX_REPLY) : undefined;
      const start = (await session.getStreamTailIndex()) + 1;
      await session.send(input.message, { auth: deps.auth });
      await noteMessage(deps, session.id, input.message);
      const result = await chatResult(session.id, await readChat(session, { startIndex: start, waitMs: Math.max(0, waitMs - (Date.now() - began)), requireNewTurn: true }), deps, false, true);
      return earlier === undefined ? result : { ...result, previous_reply: earlier };
    }
    case "read_chat": {
      const input = readInput.parse(args ?? {});
      if (await deps.ownChat(input.chat_id) === null) throw new ToolError("No chat with that chat_id belongs to you in this workspace.");
      const session = deps.attach(input.chat_id);
      const olderTurns = input.older_turns ?? 0;
      return chatResult(session.id, await readChat(session, { startIndex: -HISTORY_EVENTS, waitMs: seconds(input.wait_seconds, 0), requireNewTurn: false, olderTurns }), deps, true, false, olderTurns);
    }
    case "list_chats": {
      const input = listInput.parse(args ?? {});
      const chats = await deps.listChats({ search: input.search?.trim() || null, limit: input.limit ?? 20 });
      return {
        chats: chats.map((chat) => ({
          chat_id: chat.id,
          title: chat.title,
          status: listedStatus(chat.status),
          updated_at: chat.updatedAt,
          preview: chat.lastMessagePreview,
          started_in: chat.origin.channel === "mcp" ? chat.origin.label ?? "connected app" : chat.origin.channel === "web" ? "Puffle" : chat.origin.channel,
          can_continue: chat.origin.channel === "mcp",
          url: deps.chatUrl(chat.id)
        }))
      };
    }
    case "answer": {
      const input = answerInput.parse(args ?? {});
      const session = await continuable(deps, input.chat_id);
      const start = await requireOpenRequests(session, input.answers.map((answer) => answer.request_id));
      await session.respond(input.answers.map((answer) => ({
        requestId: answer.request_id,
        ...(answer.option_id === undefined ? {} : { optionId: answer.option_id }),
        ...(answer.text === undefined ? {} : { text: answer.text })
      })), { auth: deps.auth });
      const answered = new Set(input.answers.map((answer) => answer.request_id));
      const state = await readChat(session, { startIndex: -HISTORY_EVENTS, waitMs: seconds(input.wait_seconds, DEFAULT_WAIT_SECONDS), requireNewTurn: false, settleAfter: start, answered });
      return chatResult(session.id, state, deps, false);
    }
    case "model": {
      const input = modelInput.parse(args ?? {});
      if (deps.models === undefined || deps.selectModel === undefined) throw new ToolError("Choosing a model is not available here.");
      if (input.model === undefined) {
        // Its management notes tell Puffle's own model how to call workspace; this app uses this tool instead.
        const { management: _management, ...models } = await deps.models() as Record<string, unknown>;
        return models;
      }
      const selected = await deps.selectModel(input.model) as Record<string, unknown>;
      if (selected.ok === false) throw new ToolError(`Could not switch to ${input.model}: ${typeof selected.error === "string" ? selected.error : "that model is not available"}. Call model with no arguments to see the choices.`);
      return selected;
    }
    case "read_file": {
      const input = fileInput.parse(args ?? {});
      const { file, name, mediaType, data } = await chatFile(deps, input.chat_id, input.file_id);
      const content = input.format === "base64" ? { type: "text", text: data }
        : mediaType.startsWith("image/") ? { type: "image", data, mimeType: mediaType }
        : textual(file) ? { type: "text", text: Buffer.from(file.bytes).toString("utf8") }
          : { type: "resource", resource: { uri: fileUri(deps, input.chat_id, input.file_id), mimeType: mediaType, blob: data } };
      return new McpContent([content], { chat_id: input.chat_id, file_id: input.file_id, filename: name, media_type: mediaType, bytes: file.bytes.byteLength, ...(input.format === undefined ? {} : { encoding: input.format }) });
    }
    case "stop": {
      const input = stopInput.parse(args ?? {});
      const session = await continuable(deps, input.chat_id);
      // Stop never waits on a slow history read: past the cap it cancels without a settle mark.
      const tail = session.getStreamTailIndex().then((index) => index + 1, () => undefined);
      const start = await Promise.race([tail, new Promise<undefined>((resolve) => setTimeout(resolve, STOP_HISTORY_WAIT_MS))]);
      await session.cancel();
      // Puffle stops between steps, so a long-running command can hold the turn open.
      const state = await readChat(session, { startIndex: -HISTORY_EVENTS, waitMs: STOP_WAIT_MS, requireNewTurn: false, settleAfter: start });
      await settleConnections(state, deps);
      const status = state.status();
      const stopped = status === "idle" || status === "completed" || status === "failed" || status === "cancelled";
      return {
        chat_id: session.id,
        stopped,
        status,
        ...(stopped ? finishedWork(state.turns.at(-1)) : {}),
        ...(stopped ? {} : { next: status === "working"
          ? "Puffle stops when its current step finishes. Call read_chat to confirm."
          : "The chat is still waiting on a question, approval or sign-in. Call read_chat to confirm it stopped, or answer it." })
      };
    }
    default:
      throw new RpcError(-32602, `Unknown tool: ${name}`);
  }
}

class RpcError extends Error {
  constructor(readonly code: number, message: string) { super(message); }
}

interface RpcRequest { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown }

async function handleRpc(message: RpcRequest, deps: McpServerDependencies): Promise<Record<string, unknown> | null> {
  const isRequest = message.id !== undefined && message.id !== null;
  const reply = (body: Record<string, unknown>) => (isRequest ? { jsonrpc: "2.0", id: message.id, ...body } : null);
  if (message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    return isRequest ? { jsonrpc: "2.0", id: message.id, error: { code: -32600, message: "Invalid request" } } : null;
  }
  const params = (typeof message.params === "object" && message.params !== null ? message.params : {}) as Record<string, unknown>;
  try {
    switch (message.method) {
      case "initialize": {
        const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
        const protocolVersion = (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested) ? requested : MCP_PROTOCOL_VERSIONS[0];
        return reply({ result: { protocolVersion, capabilities: { tools: { listChanged: false }, resources: {} }, serverInfo: { name: "puffle", title: "Puffle", version: "1.0.0" }, instructions: INSTRUCTIONS } });
      }
      case "ping": return reply({ result: {} });
      case "tools/list": return reply({ result: { tools: MCP_TOOLS } });
      // Files are listed per chat by read_chat, so there is nothing to list here.
      case "resources/list": return reply({ result: { resources: [] } });
      case "resources/templates/list": return reply({ result: { resourceTemplates: [] } });
      case "resources/read": {
        if (typeof params.uri !== "string") throw new RpcError(-32602, "resources/read needs a uri");
        return reply({ result: { contents: [await readResource(params.uri, deps)] } });
      }
      case "tools/call": {
        if (typeof params.name !== "string") throw new RpcError(-32602, "tools/call needs a tool name");
        try {
          const result = await callMcpTool(params.name, params.arguments, deps);
          if (result instanceof McpContent) return reply({ result: { content: result.content, structuredContent: result.structured } });
          return reply({ result: { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result } });
        } catch (cause) {
          if (cause instanceof RpcError) throw cause;
          const text = cause instanceof ToolError ? cause.message
            : cause instanceof z.ZodError ? `Invalid arguments: ${cause.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`).join("; ")}`
            : "Puffle could not do that right now. Try again.";
          if (!(cause instanceof ToolError) && !(cause instanceof z.ZodError)) console.error("mcp tool failed", { tool: params.name, error: cause instanceof Error ? cause.name : "unknown" });
          return reply({ result: { content: [{ type: "text", text }], isError: true } });
        }
      }
      default:
        if (message.method.startsWith("notifications/")) return null;
        throw new RpcError(-32601, `Method not found: ${message.method}`);
    }
  } catch (cause) {
    if (cause instanceof RpcError) return reply({ error: { code: cause.code, message: cause.message } });
    throw cause;
  }
}

const jsonHeaders = { "content-type": "application/json", "cache-control": "no-store" };

/** One MCP Streamable HTTP POST, answered as JSON. The server keeps no MCP session. */
export async function handleMcpPost(request: Request, deps: McpServerDependencies): Promise<Response> {
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== deps.origin) return Response.json({ error: "origin not allowed" }, { status: 403 });
  const text = await request.text();
  if (text.length > MAX_BODY) return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request too large" } }, { status: 413, headers: jsonHeaders });
  let body: unknown;
  try { body = JSON.parse(text); } catch {
    return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400, headers: jsonHeaders });
  }
  const batch = Array.isArray(body);
  const messages = (batch ? body : [body]) as RpcRequest[];
  if (messages.length === 0 || messages.length > 20) return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } }, { status: 400, headers: jsonHeaders });
  const token = batch ? undefined : progressToken(messages[0]);
  if (token !== undefined && (request.headers.get("accept") ?? "").includes("text/event-stream")) return streamed(messages[0], token, deps);
  const replies = (await Promise.all(messages.map((message) => handleRpc(typeof message === "object" && message !== null ? message : {}, deps)))).filter((reply) => reply !== null);
  if (replies.length === 0) return new Response(null, { status: 202 });
  return Response.json(batch ? replies : replies[0], { headers: jsonHeaders });
}

function progressToken(message: unknown): string | number | undefined {
  if (typeof message !== "object" || message === null) return undefined;
  const { method, params } = message as RpcRequest;
  if (method !== "tools/call" || typeof params !== "object" || params === null) return undefined;
  const meta = (params as { _meta?: unknown })._meta;
  const token = typeof meta === "object" && meta !== null ? (meta as { progressToken?: unknown }).progressToken : undefined;
  return typeof token === "string" || typeof token === "number" ? token : undefined;
}

/** Streamable HTTP lets one call answer as an event stream, so a long wait can report progress and keep the app's timeout from firing. */
function streamed(message: RpcRequest, token: string | number, deps: McpServerDependencies): Response {
  const encoder = new TextEncoder();
  let timer: ReturnType<typeof setInterval> | undefined;
  let open = true;
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (value: unknown) => {
        if (open) controller.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify(value)}\n\n`));
      };
      let progress = 0;
      timer = setInterval(() => {
        progress += 1;
        send({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, progress, message: "Waiting for Puffle." } });
      }, deps.progressIntervalMs ?? PROGRESS_INTERVAL_MS);
      try {
        const reply = await handleRpc(message, deps).catch((cause: unknown) => ({ jsonrpc: "2.0", id: message.id, error: { code: -32603, message: cause instanceof Error ? cause.message : "Internal error" } }));
        if (reply !== null) send(reply);
      } finally {
        clearInterval(timer);
        if (open) controller.close();
        open = false;
      }
    },
    // The app hung up: the chat carries on, and nothing more is written to the closed stream.
    cancel() {
      open = false;
      clearInterval(timer);
    }
  });
  return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform" } });
}
