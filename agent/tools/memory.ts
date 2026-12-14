import { defineTool } from "eve/tools";
import { z } from "zod";
import { isTranscriptPath, TranscriptIndexBackfillPendingError } from "@puffle/memory";
import { memoryPackagesFor } from "../lib/memory";
import { withOrgScope } from "../lib/org";
import { transcriptReader, readTranscriptPassage, ConversationRecallUnavailableError, conversationRecallUnavailable } from "../lib/conversation-recall.ts";
import { readCurrentSlackChannel } from "../lib/slack-channel-context.ts";
import { readCurrentSlackThread } from "../lib/slack-thread-context.ts";

function noteReadGuidance(lines: readonly { path: string }[]) {
  const paths = [...new Set(lines.map((line) => line.path))];
  if (paths.length === 0) return {};
  const notes = paths.filter((path) => !path.endsWith("/index.md"));
  return {
    guidance: "Note search returns matching lines only, not complete notes. Open the relevant requiredReads before answering from saved facts. Titles and index summaries can omit the requested detail; do not infer it from them.",
    requiredReads: (notes.length > 0 ? notes : paths).map((path) => ({ tool: "memory", action: "read", path }))
  };
}

/**
 * Memory is a small set of markdown packages the agent reads like files. The
 * org package is shared by the workspace, the current person's package is
 * theirs, an automation's package belongs to that automation. Which packages a
 * turn can see is decided from the verified session, never from an argument,
 * so a path outside the mounted packages is simply not there.
 *
 * The chat model only reads. Memory is written by the extractor that runs
 * after each turn's reply is delivered (`lib/memory-extractor.ts`), and shared
 * packages (`org/`, `connections/`) only once a member approves the change in
 * the console, so nothing here depends on the model remembering to save, and
 * nothing shared is written from inside a turn.
 */
const inputSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("tree").describe("List every file in the mounted memory packages with its type, description, and revision.")
  }),
  z.object({
    action: z.literal("read").describe("Read one memory file, or open a transcript path returned by search. Transcript passages are bounded; pass nextOffset as offset to continue."),
    path: z.string().min(1).max(400),
    offset: z.number().int().min(0).max(100_000_000).optional()
  }),
  z.object({
    action: z.literal("thread").describe("Read the current Slack thread, including its opening message even if an agent posted it. No other thread can be selected. Pass nextAfter as after to read the next page. Check status and truncation before quoting; access failures are not empty search results."),
    after: z.string().regex(/^\d{10,16}\.\d{6}$/).optional(),
    messageTs: z.string().regex(/^\d{10,16}\.\d{6}$/).optional().describe("Read one message within the current thread. Use this with offset for a long message; omit after."),
    offset: z.number().int().min(0).max(100_000_000).optional().describe("Pass the message's nextOffset to read its remaining text, with its ts as messageTs.")
  }),
  z.object({
    action: z.literal("channel").describe("Read the current Slack channel's recent messages, paged backwards. No other channel can be selected. Pass nextBefore as before for earlier messages. A message with a nonzero replyCount has a thread this action cannot open. Check status and truncation before quoting; access failures are not empty search results."),
    before: z.string().regex(/^\d{10,16}\.\d{6}$/).optional()
  }),
  z.object({
    action: z.literal("search").describe(
      "Search notes and accessible past conversations. Note results are matching lines only: open relevant requiredReads before answering about saved facts, not just their titles or index summaries. If status is indexing, repeat the same search from offset 0 while older archives are indexed. Use source conversations for earlier messages, and scope current when the request refers to this conversation. Continue with nextOffset and the same query and scope when non-null, even when a page has no visible results. Read matching transcript paths before quoting; a related report is not the requested source."
    ),
    query: z.string().min(1).max(400),
    source: z.enum(["all", "notes", "conversations"]).optional(),
    scope: z.enum(["workspace", "current"]).optional(),
    offset: z.number().int().min(0).max(100_000_000).optional().describe("Pass a search result's nextOffset to continue the same query and scope."),
    limit: z.number().int().min(1).max(50).optional()
  })
]);

export default defineTool({
  description:
    "Read this workspace's durable memory: markdown packages of small typed notes (`org/` shared, `users/<id>/` the current person's, `automations/<id>/` on agent runs, `connections/<service>/` for runtime-confirmed services). Connection notes are historical context, never proof that a service is currently connected or authorized. Each package has an `index.md` of standing facts and links, which is already in your context; other notes are one topic each. `tree` lists files, `read` opens a note or a bounded transcript passage, `thread` reads the current verified Slack thread with pagination, `channel` reads recent messages of the current verified Slack channel with back-pagination, and `search` searches notes and accessible transcripts independently. Use source conversations for earlier messages, scope current for this conversation, and read the exact source before quoting it. Memory is read-only here: a background pass writes down what matters after each turn, so do not try to save notes yourself.",
  inputSchema,
  async execute(input, ctx) {
    return withOrgScope(ctx, async () => {
      if (input.action === "thread") {
        if (input.offset !== undefined && input.messageTs === undefined) return { status: "unavailable", reason: "message_timestamp_required" };
        return readCurrentSlackThread(ctx, input.after, input.messageTs === undefined ? undefined : { messageTs: input.messageTs, offset: input.offset });
      }
      if (input.action === "channel") {
        return readCurrentSlackChannel(ctx, input.before);
      }
      const packages = memoryPackagesFor(ctx);

      if (input.action === "tree") {
        return { packages: await packages.tree() };
      }

      if (input.action === "read") {
        if (isTranscriptPath(input.path)) return readTranscriptPassage(ctx, input.path, input.offset);
        const note = await packages.read(input.path);
        if (!note) return { found: false as const, path: input.path };
        return { found: true as const, ...note };
      }

      const current = input.scope === "current";
      const source = input.source ?? "all";
      const options = {
        ...(input.limit === undefined ? {} : { limit: input.limit }),
        notes: source !== "conversations",
        transcripts: source !== "notes" && (!current || typeof ctx.session.id === "string"),
        // A private exact match must not suppress readable partial candidates
        // before the visibility checks below can inspect them.
        transcriptFilters: { includePartialMatches: true, ...(current ? { tags: { session: ctx.session.id } } : {}) }
      };
      let canRead: Awaited<ReturnType<typeof transcriptReader>>;
      try {
        canRead = options.transcripts ? await transcriptReader(ctx) : async () => false;
      } catch (error) {
        if (error instanceof ConversationRecallUnavailableError) return conversationRecallUnavailable;
        throw error;
      }
      const transcripts = [];
      let offset = input.offset ?? 0;
      let lines: Awaited<ReturnType<typeof packages.search>>["lines"] = [];
      // Scan bounded batches until enough visible hits are found. If the budget
      // runs out, a continuation keeps lower-ranked accessible results reachable.
      for (let batch = 0; batch < 5; batch++) {
        let result: Awaited<ReturnType<typeof packages.search>>;
        try {
          result = await packages.search(input.query, { ...options, notes: batch === 0 && options.notes,
            transcriptOffset: offset, transcriptLimit: 50 });
        } catch (error) {
          if (error instanceof TranscriptIndexBackfillPendingError) return {
            status: "indexing" as const,
            reason: "conversation_index_backfill_pending" as const,
            detail: error.message,
            nextOffset: 0
          };
          throw error;
        }
        if (batch === 0) lines = result.lines;
        const visible = await Promise.all(result.transcripts.map((hit) => canRead(hit.path)));
        for (const [index, hit] of result.transcripts.entries()) {
          offset++;
          if (!visible[index]) continue;
          transcripts.push({ ...hit, snippet: hit.snippet.slice(0, 4_000), truncated: hit.snippet.length > 4_000 });
          if (transcripts.length >= (input.limit ?? 10)) {
            return { ...noteReadGuidance(lines), lines, transcripts, nextOffset: index === result.transcripts.length - 1 && result.transcripts.length < 50 ? null : offset };
          }
        }
        if (result.transcripts.length < 50) return { ...noteReadGuidance(lines), lines, transcripts, nextOffset: null };
      }
      return { ...noteReadGuidance(lines), lines, transcripts, nextOffset: offset };
    });
  }
});
