import { defineTool } from "eve/tools";
import { z } from "zod";
import { DriveBlobError } from "../lib/drive-blobs.ts";
import { consoleFetchUrl } from "../lib/console-origin.ts";
import { copyToComputer, saveFromComputer, type ComputerShell } from "../lib/drive-computer-files.ts";
import {
  DriveAccessError,
  DriveValidationError,
  createSharedDrive,
  deleteDriveFile,
  driveFileLink,
  finishDriveUpload,
  listDriveFiles,
  listDriveMembers,
  listDrives,
  readDriveFile,
  shareDrive,
  startDriveUpload,
  unshareDrive,
  writeDriveFile,
  type Drive
} from "../lib/drives-store";
import { memberId, withHumanOrgScope, withOrgScope } from "../lib/org";

const inputSchema = z.discriminatedUnion("action", [
  z.object({
    action: z
      .literal("list")
      .describe(
        "List the drives the person you are talking to can reach: their own drive, the workspace's organization drive, and every drive shared with them. Call this first, since every other action names a drive by id."
      )
  }),
  z.object({
    action: z.literal("files").describe("List the files in one drive."),
    driveId: z.string().uuid().describe("The drive to look in.")
  }),
  z.object({
    action: z
      .literal("read")
      .describe(
        "Read one text file out of a drive, up to a megabyte. A file that is bigger or is not text comes back as a link instead; to work on it, use copy_to_computer."
      ),
    driveId: z.string().uuid(),
    name: z.string().min(1).max(1024).describe("The file's name inside the drive, such as notes/pricing.md."),
    arrivalId: z
      .string()
      .max(64)
      .optional()
      .describe(
        "Only for a run a drive upload triggered: the file.arrivalId from its trigger data, which reads the bytes that upload actually was even when the name was re-uploaded since. Omit it to read whatever the name holds now."
      )
  }),
  z.object({
    action: z
      .literal("link")
      .describe(
        "A link to download one file, good for fifteen minutes. To work on a file in the computer, use copy_to_computer instead."
      ),
    driveId: z.string().uuid(),
    name: z.string().min(1).max(1024),
    arrivalId: z
      .string()
      .max(64)
      .optional()
      .describe(
        "Only for a run a drive upload triggered: the file.arrivalId from its trigger data, which links to the bytes that upload actually was even when the name was re-uploaded since. Omit it for the file under the name now."
      )
  }),
  z.object({
    action: z
      .literal("write")
      .describe(
        "Write a text file into a drive, replacing it if it is already there. Needs edit access, which a viewer does not have. Only text, and only up to a megabyte: a person uploads anything bigger from the console."
      ),
    driveId: z.string().uuid(),
    name: z.string().min(1).max(1024).describe("The file's name inside the drive. Folders are separated by /."),
    content: z.string().describe("The file's whole contents. This replaces what was there.")
  }),
  z.object({
    action: z
      .literal("save_from_computer")
      .describe(
        "Save a file from this chat's computer into a drive, replacing a file of the same name. Any type and size the drive allows; the bytes go straight from the computer to the drive. Needs edit access. For files a person wants to keep, such as reports, data and documents: never a repository or an archive of one, dependencies, build output, caches or credentials. Code lasts through git, committed and pushed on a branch. Files under .git, node_modules, .venv, venv and __pycache__ are refused."
      ),
    driveId: z.string().uuid(),
    name: z.string().min(1).max(1024).describe("The file's name inside the drive. Folders are separated by /."),
    path: z.string().min(1).max(4096).describe("The file in the computer. An absolute path is safest; a relative one is taken from /workspace, where bash runs, and a leading ~ or $HOME is the home, as bash would read them.")
  }),
  z.object({
    action: z
      .literal("copy_to_computer")
      .describe("Copy a file from a drive into this chat's computer to work on it, replacing what is at that path."),
    driveId: z.string().uuid(),
    name: z.string().min(1).max(1024).describe("The file's name inside the drive."),
    path: z.string().min(1).max(4096).describe("Where to put it in the computer. An absolute path is safest; a relative one is taken from /workspace, where bash runs, and a leading ~ or $HOME is the home, as bash would read them."),
    arrivalId: z
      .string()
      .max(64)
      .optional()
      .describe(
        "Only for a run a drive upload triggered: the file.arrivalId from its trigger data, which copies the bytes that upload actually was even when the name was re-uploaded since. Omit it for the file under the name now."
      )
  }),
  z.object({
    action: z.literal("delete_file").describe("Remove one file from a drive. Needs edit access."),
    driveId: z.string().uuid(),
    name: z.string().min(1).max(1024)
  }),
  z.object({
    action: z
      .literal("create")
      .describe(
        "Open a shared drive owned by the person you are talking to. Idempotent by name, so a drive that already exists comes back rather than being duplicated."
      ),
    name: z.string().min(1).max(120).describe("What the drive is called. Short, and about what it holds.")
  }),
  z.object({
    action: z.literal("members").describe("Who a drive is shared with, and whether each of them can edit it."),
    driveId: z.string().uuid()
  }),
  z.object({
    action: z
      .literal("share")
      .describe(
        "Share a drive with one member of this workspace. Only the drive's owner can, and the member is named by their user id, which the members list and the organization section of the workspace tool report."
      ),
    driveId: z.string().uuid(),
    memberId: z.string().min(1).max(200).describe("The user id of the member to share with."),
    role: z.enum(["editor", "viewer"]).describe("editor can change the drive's files, viewer can only read them.")
  }),
  z.object({
    action: z.literal("unshare").describe("Take a member's access to a drive back. Only the owner can."),
    driveId: z.string().uuid(),
    memberId: z.string().min(1).max(200)
  })
]);

function unsupportedAction(input: never): never {
  throw new Error(`unsupported drives action: ${String((input as { action?: unknown }).action)}`);
}

function described(drive: Drive) {
  return {
    driveId: drive.id,
    kind: drive.kind,
    name: drive.name,
    yourAccess: drive.role,
    fileCount: drive.fileCount,
    bytesUsed: drive.bytes,
    bytesLimit: drive.bytesLimit
  };
}

/** Whether these bytes are text worth putting in a turn, rather than a file to download. */
function asText(bytes: Uint8Array, contentType: string): string | null {
  const looksBinary = bytes.includes(0);
  const claimsText =
    contentType.startsWith("text/") ||
    /^application\/(json|xml|x-ndjson|javascript|yaml)/.test(contentType) ||
    contentType === "application/octet-stream";
  if (looksBinary || !claimsText) return null;
  const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  return text.includes("\ufffd") ? null : text;
}

/** A text file's type follows its name, since that is all puffle knows about it. */
function textType(name: string): string {
  const suffix = name.toLowerCase().split(".").pop() ?? "";
  if (suffix === "json") return "application/json";
  if (suffix === "csv") return "text/csv";
  if (suffix === "html" || suffix === "htm") return "text/html";
  if (suffix === "md") return "text/markdown";
  return "text/plain";
}

/**
 * Drives: permissioned files, as against memory, which is the workspace's and
 * which every chat in it reads. A member has their own drive, the workspace has
 * one drive everybody can write to, and a shared drive reaches exactly the
 * people its owner gave it to.
 *
 * The member asking is taken from the verified turn and never from an argument,
 * so the model cannot read one person's drive by naming them: `memberId` in the
 * share and unshare actions is who a grant is being written for, and the check
 * that the grant may be written at all is against the caller. Every action goes
 * through the store's own access lookup, so a drive nobody shared is refused the
 * same way as a drive that does not exist.
 *
 * Reads take any principal, since an automation working on a shared drive is the
 * point of a shared drive, while creating one and changing who can reach it take
 * a person in the conversation: permission is not something an unattended turn
 * gets to widen.
 *
 * A drive holds files of any type up to ten gigabytes, which is far more than a
 * turn can hold, so `read` is for text up to a megabyte and everything else is a
 * signed link. `save_from_computer` and `copy_to_computer` move a file of
 * any size between a drive and the computer without its bytes passing through
 * this process or the model.
 */
export default defineTool({
  description:
    "Puffle's own file storage, not Google Drive or another external service. For external storage, discover its connected operations with run. " +
    "Drives: files that belong to a person or to a group, with permissions, as against memory, which belongs to the whole workspace. `list` shows the drives the person you are talking to can reach, with your own access to each: their personal drive, the organization drive everybody in the workspace can write to, and any drive shared with them. `files`, `read`, `link`, `write` and `delete_file` work inside one drive by id, and writing needs edit access rather than just sight of the drive. A drive holds uploaded files of any kind, so `read` returns text up to a megabyte and `link` gives a fifteen-minute download url. `save_from_computer` saves a file of any kind from this chat's computer into a drive, and `copy_to_computer` brings one back to work on. The computer is scratch for this chat, so a file a person wants to keep is saved to a drive; code in a git repository lasts through git instead, committed and pushed on a branch. `create` opens a new shared drive owned by that person, idempotent by name. `members`, `share` and `unshare` show and change who a drive reaches, and only its owner can change that. Use a drive when the user asks where a file lives, asks you to put something somewhere they or their team can find it later, or asks who can see something. Do not use it for what you have learnt and want to remember, which is the memory tool: a drive's files are never searched by memory and never injected into a turn, so a fact put only in a drive is a fact you will not recall unless you read it back. Creating a drive or changing its permissions requires a person in the conversation.",
  inputSchema,
  async execute(input, ctx) {
    if (input.action === "create" || input.action === "share" || input.action === "unshare") {
      const write = input;
      return withHumanOrgScope(ctx, async (caller) => {
        const asking = memberId(caller);
        try {
          if (write.action === "create") {
            const { drive, created } = await createSharedDrive(caller.orgId, asking, write.name);
            return { ok: true as const, created, drive: described(drive) };
          }
          if (write.action === "share") {
            const member = await shareDrive(caller.orgId, asking, write.driveId, write.memberId, write.role);
            return { ok: true as const, shared: member };
          }
          const removed = await unshareDrive(caller.orgId, asking, write.driveId, write.memberId);
          return { ok: true as const, removed, memberId: write.memberId };
        } catch (cause) {
          return refused(cause);
        }
      });
    }

    return withOrgScope(ctx, async (caller) => {
      const asking = memberId(caller);
      try {
        switch (input.action) {
          case "list":
            return {
              ok: true as const,
              drives: (await listDrives(caller.orgId, asking)).map(described)
            };
          case "files":
            return {
              ok: true as const,
              driveId: input.driveId,
              files: await listDriveFiles(caller.orgId, asking, input.driveId)
            };
          case "read": {
            const found = await readDriveFile(caller.orgId, asking, input.driveId, input.name, input.arrivalId);
            if (found === null) return { ok: false as const, reason: "There is no file by that name in that drive." };
            const content = asText(found.bytes, found.file.contentType);
            if (content === null) {
              const link = await driveFileLink(caller.orgId, asking, input.driveId, input.name, input.arrivalId);
              return {
                ok: true as const,
                driveId: input.driveId,
                file: found.file,
                reason: "That file is not text, so here is a link to download it in the sandbox instead.",
                url: link === null ? null : consoleFetchUrl(link.url)
              };
            }
            return { ok: true as const, driveId: input.driveId, file: found.file, content };
          }
          case "link": {
            const link = await driveFileLink(caller.orgId, asking, input.driveId, input.name, input.arrivalId);
            if (link === null) return { ok: false as const, reason: "There is no file by that name in that drive." };
            return { ok: true as const, driveId: input.driveId, file: link.file, url: consoleFetchUrl(link.url) };
          }
          case "write": {
            const file = await writeDriveFile(
              caller.orgId,
              asking,
              input.driveId,
              input.name,
              new TextEncoder().encode(input.content),
              textType(input.name)
            );
            return { ok: true as const, driveId: input.driveId, file };
          }
          case "save_from_computer":
          case "copy_to_computer": {
            let shell: ComputerShell;
            try {
              shell = await ctx.getSandbox() as unknown as ComputerShell;
            } catch {
              return { ok: false as const, reason: "This chat has no computer to move a file with." };
            }
            if (input.action === "copy_to_computer") {
              const link = await driveFileLink(caller.orgId, asking, input.driveId, input.name, input.arrivalId);
              if (link === null) return { ok: false as const, reason: "There is no file by that name in that drive." };
              // a self-hosted deployment's local blob link is relative, and curl on
              // the computer needs the console's own address for it
              const copied = await copyToComputer(shell, input.path, { file: link.file, url: consoleFetchUrl(link.url), size: link.file.size });
              return copied.ok ? { ok: true as const, driveId: input.driveId, file: copied.file, path: copied.path } : copied;
            }
            const { driveId, name } = input;
            let claimed = name;
            let arrivalId: string | undefined;
            const saved = await saveFromComputer(shell, input.path, name, {
              async begin(size, contentType) {
                // The agent's own save, like `write`: it never fires the drive's
                // triggers, or a run saving into a drive it watches would queue
                // the next run forever.
                const upload = await startDriveUpload(caller.orgId, asking, driveId, name, size, contentType, { origin: "agent" });
                claimed = upload.name;
                arrivalId = upload.arrivalId;
                return { url: consoleFetchUrl(upload.url), expiresAt: upload.expiresAt };
              },
              // Finishes this save's own claim only, never a later upload that
              // took the same name while the computer was still sending.
              finish: () => finishDriveUpload(caller.orgId, asking, driveId, claimed, { notifyStored: false, arrivalId })
            });
            return saved.ok ? { ok: true as const, driveId, file: saved.file, path: saved.path } : saved;
          }
          case "delete_file": {
            const removed = await deleteDriveFile(caller.orgId, asking, input.driveId, input.name);
            return { ok: true as const, driveId: input.driveId, name: input.name, removed };
          }
          case "members":
            return {
              ok: true as const,
              driveId: input.driveId,
              members: await listDriveMembers(caller.orgId, asking, input.driveId)
            };
          default:
            return unsupportedAction(input);
        }
      } catch (cause) {
        return refused(cause);
      }
    });
  }
});

/**
 * A refusal is an answer. The model can read it and try something else, where an
 * exception costs the turn, and neither message says anything about a drive the
 * caller was not given.
 */
function refused(cause: unknown): { ok: false; reason: string } {
  if (
    cause instanceof DriveAccessError ||
    cause instanceof DriveValidationError ||
    cause instanceof DriveBlobError
  ) {
    return { ok: false, reason: cause.message };
  }
  throw cause;
}
