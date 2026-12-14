import { defineHook } from "eve/hooks";
import type { SandboxSession } from "eve/sandbox";
import {
  chatImageFailure, chatImageStorageConfigured, loadChatImage, restorableChatImages, saveChatImage
} from "../lib/chat-images";
import {
  listFileAttachmentUploads, sessionComputerOwner
} from "@puffle/memory";
import { consoleEnvironment } from "../lib/console-store";
import { getTrustedConsoleChatLineage } from "../lib/console-store";
import { memberId, requireOrgCaller, withOrgScope, type OrgScopedContext } from "../lib/org";
import { rememberSandboxScope, sessionComputerIdentity } from "../lib/sandbox-scope";
import { uploadedChatImages } from "../lib/uploaded-chat-images";
import { parseAttachmentReferences } from "../lib/file-upload-contract";
import { AttachmentPreparationError, prepareAcceptedFileAttachments, type AttachmentComputer } from "../lib/file-attachment-preparation";
import { attachedFilesInMessage } from "../lib/chat-file-markers";
import { listStoredUploadedChatFiles, type StoredChatFile } from "../lib/chat-files";
import { listChatFileCopies, type ChatFileCopy } from "../lib/chat-file-copies";
import { prepareUploadedChatFiles } from "../lib/chat-file-preparation";
import { userMessageText } from "../lib/session-event-text.ts";

/** Lineage files materialized per turn on top of the message's own markers. */
const MAX_TURN_CHAT_FILES = 16;

/** Stage and persist received image bytes before they disappear from the browser's live state. */
export default defineHook({
  events: {
    "turn.started": async (_event, ctx) => {
      await withOrgScope(ctx, async ({ orgId }) => {
        rememberSandboxScope(ctx.session.id, orgId);
        const images = await restorableChatImages({
          orgId, environment: consoleEnvironment(), sourceSessionId: ctx.session.id
        });
        if (images.length === 0) return;
        const sandbox = await ctx.getSandbox();
        const present = await presentChatImagePaths(sandbox, images.map((image) => image.path));
        for (const image of images) {
          if (present.has(image.path)) continue;
          if (await sandbox.readBinaryFile({ path: image.path }) !== null) continue;
          const restored = await loadChatImage(image.identity);
          if (restored === null) throw new Error("restorable chat image disappeared");
          await sandbox.writeBinaryFile({ path: image.path, content: restored.bytes });
        }
      });
    },
    "delivery.consumed": async (delivery, ctx) => {
      const event = { data: { turnId: delivery.data.turnId, message: userMessageText(delivery.data.parts) } };
      const images = uploadedChatImages(delivery.data.parts.map(part => part.kind === "text" ? { type: "text", text: part.text }
        : part.unavailable === true ? null : { type: "file", url: part.url ?? part.ref, filename: part.filename, mediaType: part.mediaType }));
      await withOrgScope(ctx, async ({ orgId }) => {
        rememberSandboxScope(ctx.session.id, orgId);
        // One verified discovery snapshot for this invocation; copy claims and owner fences stay fresh.
        const lineage = await getTrustedConsoleChatLineage(orgId, ctx.session.id);
        const sourceSessionIds = [...new Set([...(lineage?.priorSessionIds ?? []), ctx.session.id])];
        await prepareAcceptedFileAttachmentsForTurn(event, ctx, orgId, sourceSessionIds);
        await materializeUploadedChatFilesForTurn(event, ctx, orgId, sourceSessionIds);
        if (images.length > 0) {
          const sandbox = await ctx.getSandbox();
          for (const image of images) {
            await sandbox.writeBinaryFile({ path: image.sandboxPath, content: image.bytes });
          }
          if (chatImageStorageConfigured()) {
            try {
              for (const image of images) {
                await saveChatImage({
                  orgId, environment: consoleEnvironment(), sourceSessionId: ctx.session.id,
                  turnId: event.data.turnId, callId: image.callId
                }, image);
              }
            } catch (cause) {
              // Persistence is best effort here: the sandbox has the working copy,
              // and the authenticated media reader can retry publishing it later.
              console.warn("chat upload persistence deferred", {
                sessionId: ctx.session.id, turnId: event.data.turnId, ...chatImageFailure(cause)
              });
            }
          }
        }
      });
    }
  }
});

/** Fresh presence only: live edits win, and inconclusive probes retain the byte-read path. */
async function presentChatImagePaths(
  sandbox: Pick<SandboxSession, "run" | "resolvePath">,
  paths: readonly string[]
): Promise<Set<string>> {
  const present = new Set<string>();
  // Bound command bytes as well as item count, including quoted 1,000-character paths.
  for (let offset = 0; offset < paths.length;) {
    try {
      const batch: string[] = [];
      let command = "";
      while (offset + batch.length < paths.length && batch.length < 64) {
        const path = paths[offset + batch.length]!;
        const quoted = `'${sandbox.resolvePath(path).replaceAll("'", `'\\''`)}'`;
        const next = `p=${quoted}; if [ -f "$p" ] && [ -r "$p" ]; then printf 1; else printf 0; fi\n`;
        if (Buffer.byteLength(command + next) > 32_000) break;
        command += next;
        batch.push(path);
      }
      if (batch.length === 0) return new Set();
      const result = await sandbox.run({ command });
      const status = result.stdout.trim();
      if (result.exitCode !== 0 || status.length !== batch.length || /[^01]/.test(status)) return new Set();
      batch.forEach((path, index) => { if (status[index] === "1") present.add(path); });
      offset += batch.length;
    } catch {
      // Provider/command failures never prove absence; ordinary reads retain their errors and owner checks.
      return new Set();
    }
  }
  return present;
}

async function prepareAcceptedFileAttachmentsForTurn(
  event: { data: { message: string; turnId: string } },
  ctx: OrgScopedContext & { session: OrgScopedContext["session"] & { id: string }; getSandbox: () => Promise<AttachmentComputer> },
  orgId: string,
  sourceSessionIds: readonly string[]
): Promise<void> {
  let references;
  try { references = parseAttachmentReferences(event.data.message).references; }
  catch { throw new AttachmentPreparationError("attachment_unavailable"); }
  const caller = requireOrgCaller(ctx);
  const scope = {
    orgId,
    environment: consoleEnvironment(),
    owner: { kind: caller.principalType === "service" ? "service" as const : "member" as const, principalId: caller.principalId }
  };
  const existing = references.length === 0 ? await listFileAttachmentUploads(scope, sourceSessionIds) : undefined;
  if (existing?.length === 0) return;
  const owner = await sessionComputerOwner(ctx.session.id);
  if (owner === null || owner.tenantId !== orgId) throw new AttachmentPreparationError("attachment_unavailable");
  const identity = sessionComputerIdentity(orgId, ctx.session.id, owner.generation);
  try {
    await prepareAcceptedFileAttachments({
      scope,
      sessionId: ctx.session.id,
      turnId: event.data.turnId,
      message: event.data.message,
      sourceSessionIds,
      discoveredUploads: existing,
      ownerGeneration: owner.generation,
      computerIdentity: identity.machineKey,
      openComputer: async () => await ctx.getSandbox(),
      assertComputerCurrent: async () => {
        const current = await sessionComputerOwner(ctx.session.id);
        if (current === null || current.tenantId !== orgId || current.generation !== owner.generation) {
          throw new AttachmentPreparationError("attachment_unavailable");
        }
      }
    });
  } catch (cause) {
    const code = cause instanceof AttachmentPreparationError ? cause.code : "attachment_preparation_failed";
    console.error("chat file preparation failed", { sessionId: ctx.session.id, turnId: event.data.turnId, code });
    throw new Error(`chat file preparation failed: ${code}`);
  }
}

/**
 * Copy `upload-file:` attachments (the chunked PDF path) onto the session
 * computer so the agent can use the raw bytes, not just read them in context.
 * Unlike att_ preparation this never fails the turn: the model still receives
 * the bytes inline, and only copies proven ready are shown as paths.
 */
async function materializeUploadedChatFilesForTurn(
  event: { data: { message: string; turnId: string } },
  ctx: OrgScopedContext & { session: OrgScopedContext["session"] & { id: string }; getSandbox: () => Promise<AttachmentComputer> },
  orgId: string,
  sourceSessionIds: readonly string[]
): Promise<void> {
  try {
    const files = new Map<string, StoredChatFile>();
    for (const file of attachedFilesInMessage(event.data.message)) files.set(file.id, file);
    const scope = { orgId, environment: consoleEnvironment() };
    const owner = await sessionComputerOwner(ctx.session.id);
    if (owner === null || owner.tenantId !== orgId) {
      if (files.size > 0) {
        console.warn("chat file computer copy deferred", { sessionId: ctx.session.id, turnId: event.data.turnId, reason: "no_computer" });
      }
      return;
    }
    const identity = sessionComputerIdentity(orgId, ctx.session.id, owner.generation);
    // Committed uploads in this chat's lineage are re-materialized for this
    // session's computer, the same way att_ bindings are re-copied each turn.
    // The chunk ledger also covers files that predate copy records, and it runs
    // before the copy-ledger load so chats with no stored PDFs never pay for
    // either. Lineage work is appended after the current message's files and
    // bounded per turn, so accumulated history cannot delay or starve a fresh
    // attachment.
    const candidates = (await listStoredUploadedChatFiles({ ...scope, sourceSessionIds }))
      .filter((stored) => !files.has(stored.id));
    if (candidates.length > 0) {
      const copies = new Map((await listChatFileCopies(scope, [ctx.session.id])).map((copy) => [copy.fileId, copy]));
      const verified = (copy: ChatFileCopy | undefined) => copy !== undefined && copy.state === "ready"
        && copy.ownerGeneration === String(owner.generation) && copy.computerIdentity === identity.machineKey;
      const byAge = (a: StoredChatFile, b: StoredChatFile) =>
        (copies.get(a.id)?.updatedAt.getTime() ?? 0) - (copies.get(b.id)?.updatedAt.getTime() ?? 0);
      const pending = candidates.filter((stored) => !verified(copies.get(stored.id))).sort(byAge);
      const review = candidates.filter((stored) => verified(copies.get(stored.id))).sort(byAge);
      // Unfinished copies come first (never tried ahead of stale attempts), but
      // when they fill the whole budget one verified file is still re-checked so
      // a ready copy deleted from the computer heals instead of its stale path
      // being shown forever.
      const slots = Math.max(0, MAX_TURN_CHAT_FILES - files.size);
      const reviewTake = Math.min(review.length, Math.max(review.length > 0 ? 1 : 0, slots - pending.length), slots);
      const pendingTake = Math.min(pending.length, slots - reviewTake);
      const selected = [...pending.slice(0, pendingTake), ...review.slice(0, reviewTake)];
      const omitted = candidates.length - selected.length;
      for (const stored of selected) files.set(stored.id, stored);
      if (omitted > 0) {
        console.warn("chat file computer copy deferred", { sessionId: ctx.session.id, turnId: event.data.turnId, reason: "history_capped", omitted });
      }
    }
    if (files.size === 0) return;
    const caller = requireOrgCaller(ctx);
    const result = await prepareUploadedChatFiles({
      scope,
      principalId: memberId(caller),
      sessionId: ctx.session.id,
      turnId: event.data.turnId,
      files: [...files.values()],
      sourceSessionIds,
      ownerGeneration: owner.generation,
      computerIdentity: identity.machineKey,
      openComputer: async () => await ctx.getSandbox(),
      assertComputerCurrent: async () => {
        const current = await sessionComputerOwner(ctx.session.id);
        if (current === null || current.tenantId !== orgId || current.generation !== owner.generation) {
          throw new AttachmentPreparationError("attachment_unavailable");
        }
      }
    });
    if (result.failures.length > 0) {
      console.warn("chat file computer copy deferred", {
        sessionId: ctx.session.id, turnId: event.data.turnId, failures: result.failures
      });
    }
  } catch (cause) {
    const code = cause instanceof AttachmentPreparationError ? cause.code : "attachment_preparation_failed";
    console.warn("chat file computer copy deferred", { sessionId: ctx.session.id, turnId: event.data.turnId, code });
  }
}
