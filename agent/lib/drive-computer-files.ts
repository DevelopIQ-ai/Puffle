import { randomUUID } from "node:crypto";
import { posix } from "node:path";

/**
 * Moves one file between a chat's computer and somewhere that outlasts it.
 *
 * The computer is scratch: it stops when the chat goes quiet and is deleted a
 * week later. A file meant for later is saved somewhere lasting, and brought
 * back into a computer when it is needed again. Where it is kept is the other
 * side's business, so this file only knows a signed link for the bytes and a
 * way to finish the save. A drive is the first such place.
 *
 * The bytes go between the computer and the bucket directly with curl, so a ten
 * gigabyte file never passes through this process or the model. The link is
 * signed for one key, one method and fifteen minutes. It reaches curl through a
 * short-lived config file the command deletes, never through the command text,
 * which the provider keeps, and it is scrubbed from anything the command prints,
 * so it never enters the conversation.
 */

/** Where the `bash` tool runs every command, so where a relative path starts. */
const WORKSPACE = "/workspace";
const FILE_PATH_LIMIT = 4096;
const ERROR_TAIL = 600;
/** Long enough for a ten gigabyte file on a slow link. */
const TRANSFER_SECONDS = 3 * 60 * 60;
/**
 * A save must be finished while its claim still counts as live, or a drive read
 * in between can settle the claim as never arrived while curl is still sending.
 * The send stops this long before the claim's link expires, which leaves room
 * to finish it.
 */
const FINISH_MARGIN_SECONDS = 2 * 60;
/** The send's budget when the claim does not say when its link expires. */
const DEFAULT_SEND_SECONDS = 13 * 60;
/** curl's exit code for a transfer that ran out of time. */
const CURL_TIMED_OUT = 28;

export type ComputerShell = {
  run(options: { command: string; env?: Record<string, string> }): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  /** Written through the provider's file api, so the content is never part of a command. */
  writeTextFile(options: { path: string; content: string }): Promise<void>;
  removePath(options: { path: string; force?: boolean }): Promise<void>;
  /** The computer's own answer to where a relative path is, as its file tools use it. */
  resolvePath?(path: string): string;
};

/** The lasting side of a save: claims the space, then keeps what arrived. */
export interface SaveTarget<File> {
  /**
   * Claims room for the file and returns where its bytes go, and when the claim
   * stops counting as live: the send has to be over before then.
   */
  begin(size: number, contentType: string): Promise<{ url: string; expiresAt?: string }>;
  /** Keeps the file the bucket now holds, or forgets a claim whose bytes never arrived. */
  finish(): Promise<File>;
}

export type TransferResult<File> =
  | { ok: true; file: File; path: string }
  | { ok: false; reason: string };

const TYPE_BY_EXTENSION = new Map<string, string>([
  ["csv", "text/csv"],
  ["diff", "text/x-diff"],
  ["doc", "application/msword"],
  ["docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  ["gif", "image/gif"],
  ["gz", "application/gzip"],
  ["htm", "text/html"],
  ["html", "text/html"],
  ["jpeg", "image/jpeg"],
  ["jpg", "image/jpeg"],
  ["js", "text/javascript"],
  ["json", "application/json"],
  ["md", "text/markdown"],
  ["mov", "video/quicktime"],
  ["mp3", "audio/mpeg"],
  ["mp4", "video/mp4"],
  ["patch", "text/x-diff"],
  ["pdf", "application/pdf"],
  ["png", "image/png"],
  ["pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
  ["py", "text/x-python"],
  ["svg", "image/svg+xml"],
  ["tar", "application/x-tar"],
  ["ts", "text/plain"],
  ["tsv", "text/tab-separated-values"],
  ["txt", "text/plain"],
  ["wav", "audio/wav"],
  ["webm", "video/webm"],
  ["webp", "image/webp"],
  ["xls", "application/vnd.ms-excel"],
  ["xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  ["yaml", "application/yaml"],
  ["yml", "application/yaml"],
  ["zip", "application/zip"]
]);

/** A file's type follows its name, since that is all there is to go on. */
export function contentTypeFor(name: string): string {
  const base = name.split("/").pop() ?? name;
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "application/octet-stream" : TYPE_BY_EXTENSION.get(base.slice(dot + 1).toLowerCase()) ?? "application/octet-stream";
}

/**
 * A computer path, absolute. A relative one is taken from `/workspace`, where
 * the `bash` tool runs every command, so a file saved by name is the file a
 * command just wrote there.
 *
 * A leading `~`, `$HOME` or `${HOME}` is the home, as `bash` reads it, and the
 * computer says where that is: the model writes the path it just used in a
 * command, and a tool that took `$HOME/demo` literally looked for a folder
 * named `$HOME`. A computer that cannot say puts the home at `/workspace` too.
 */
export function computerPath(path: string, resolve?: (path: string) => string): string | null {
  if (path.length === 0 || path.length > FILE_PATH_LIMIT || path.includes("\0")) return null;
  const home = homeForm(path);
  const fromHome = home === "~" || home.startsWith("~/");
  if (!fromHome) return posix.resolve(WORKSPACE, home);
  if (resolve !== undefined) return posix.resolve(WORKSPACE, resolve(home));
  return posix.resolve(WORKSPACE, home === "~" ? "." : home.slice(2));
}

/** `$HOME` or `${HOME}` at the start of a path, in the `~` form a computer resolves. */
function homeForm(path: string): string {
  const variable = /^(?:\$HOME|\$\{HOME\})(?=\/|$)/u.exec(path);
  return variable === null ? path : `~${path.slice(variable[0].length)}`;
}

/** Where a link's config file goes: outside any working directory, one name per transfer. */
function linkFilePath(): string {
  return `/tmp/.puffle-link-${randomUUID()}`;
}

/** A curl config naming only the url, quoted the way curl reads a config value. */
function curlConfig(url: string): string {
  return `url = "${url.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"\n`;
}

/**
 * Runs one transfer whose link is in a config file. The command deletes the file
 * as it exits, whatever happens; if the command never ran, it is deleted here.
 */
async function withLinkFile(
  shell: ComputerShell,
  url: string,
  run: (linkFile: string) => ReturnType<ComputerShell["run"]>
): ReturnType<ComputerShell["run"]> {
  const linkFile = linkFilePath();
  await shell.writeTextFile({ path: linkFile, content: curlConfig(url) });
  try {
    return await run(linkFile);
  } catch (cause) {
    await shell.removePath({ path: linkFile, force: true }).catch(() => undefined);
    throw cause;
  }
}

/** Deletes the link file however the command ends. */
const DELETE_LINK_ON_EXIT = `trap 'rm -f -- "$PUFFLE_LINK"' EXIT`;

/** What a failed command said, without the signed link and kept short. */
export function scrubbed(output: string, url: string): string {
  const withoutLink = output.split(url).join("[signed link]").replace(/X-Amz-[A-Za-z]+=[^\s&"']+/g, "X-Amz-[redacted]");
  const trimmed = withoutLink.trim();
  return trimmed.length <= ERROR_TAIL ? trimmed : `...${trimmed.slice(-ERROR_TAIL)}`;
}

/**
 * Folders whose files never go to a drive. `.git` is a repository's own data,
 * and code lasts through git: committed and pushed on a branch, or cloned again.
 * The others are rebuilt by installing or running the code. This is a seatbelt
 * under the prompt's rule, not the rule itself.
 */
const NEVER_SAVED = new Set([".git", "node_modules", ".venv", "venv", "__pycache__"]);
const NEVER_SAVED_PATTERN = "(^|/)(\\.git|node_modules|\\.venv|venv|__pycache__)(/|$)";

/** Why a computer path must not be saved to a drive, or `null` when it may be. */
export function unsavedFolderReason(path: string): string | null {
  const folder = path.split("/").find((part) => NEVER_SAVED.has(part));
  if (folder === undefined) return null;
  return folder === ".git"
    ? `${path} is part of a git repository's own data. Code lasts through git: commit and push it on a branch, not to a drive.`
    : `${path} is inside ${folder}/, which installing or running the code rebuilds, so it is not saved to a drive.`;
}

/**
 * Lists an archive's entries, when the path names one, and says whether any of
 * them is in a folder that is never saved. A listing that fails says nothing,
 * since the folder check is a seatbelt and a damaged archive is still a file.
 */
const ARCHIVE_HOLDS_UNSAVED = [
  'case "$real" in',
  '  *.tar|*.tar.gz|*.tgz|*.tar.bz2|*.tbz2|*.tar.xz|*.txz) tar -tf "$real" 2>/dev/null ;;',
  "  *.zip) python3 -c 'import sys, zipfile; print(\"\\n\".join(zipfile.ZipFile(sys.argv[1]).namelist()))' \"$real\" 2>/dev/null ;;",
  `esac | grep -Eq '${NEVER_SAVED_PATTERN}' && echo holds-unsaved || echo clean`
].join("\n");

/** A file the computer can send: its size, where it really is, and whether it is an archive of what is never saved. */
type SendableFile = { size: number; real: string; archiveHoldsUnsaved: boolean };

/** The size and real path of a regular file in the computer, or why there is none. */
async function regularFile(shell: ComputerShell, path: string): Promise<SendableFile | string> {
  const result = await shell.run({
    command: [
      'if [ ! -f "$PUFFLE_FILE" ]; then echo "not a file" >&2; exit 3; fi',
      'real=$(realpath -- "$PUFFLE_FILE") || exit 3',
      'stat -c %s -- "$real" || exit 3',
      'printf \'%s\\n\' "$real"',
      ARCHIVE_HOLDS_UNSAVED
    ].join("\n"),
    env: { PUFFLE_FILE: path }
  });
  const lines = result.stdout.replace(/\n$/, "").split("\n");
  const size = Number(lines[0]);
  const verdict = lines.at(-1);
  const missing = `There is no file at ${path} in the computer.`;
  if (result.exitCode !== 0 || lines.length < 3 || !Number.isSafeInteger(size) || size < 0) return missing;
  if (verdict !== "clean" && verdict !== "holds-unsaved") return missing;
  return { size, real: lines.slice(1, -1).join("\n"), archiveHoldsUnsaved: verdict === "holds-unsaved" };
}

/**
 * Saves a computer file somewhere lasting. The space is claimed first, the
 * computer sends the bytes, and the save is finished whether or not the send
 * worked, so a failed send leaves nothing behind and never a half file.
 */
export async function saveFromComputer<File>(
  shell: ComputerShell,
  requestedPath: string,
  name: string,
  target: SaveTarget<File>
): Promise<TransferResult<File>> {
  const path = computerPath(requestedPath, shell.resolvePath?.bind(shell));
  if (path === null) return { ok: false, reason: "Give the file's path in the computer." };
  const refused = unsavedFolderReason(path);
  if (refused !== null) return { ok: false, reason: refused };
  const found = await regularFile(shell, path);
  if (typeof found === "string") return { ok: false, reason: found };
  const linked = unsavedFolderReason(found.real);
  if (linked !== null) return { ok: false, reason: linked };
  if (found.archiveHoldsUnsaved) {
    return {
      ok: false,
      reason: `${path} is an archive holding a repository's .git data or dependencies. Code lasts through git: commit and push it on a branch. Save the files a person wants to keep instead.`
    };
  }
  const size = found.size;
  const contentType = contentTypeFor(name);
  const { url, expiresAt } = await target.begin(size, contentType);
  const budget = sendBudgetSeconds(expiresAt);
  let sent: Awaited<ReturnType<ComputerShell["run"]>>;
  try {
    // No retries: a retry would restart the clock, and the whole send has to fit
    // inside the claim's life.
    sent = await withLinkFile(shell, url, (linkFile) => shell.run({
      command: `${DELETE_LINK_ON_EXIT}; curl -fsS --max-time ${String(budget)} -H "Content-Type: $PUFFLE_TYPE" --upload-file "$PUFFLE_FILE" -K "$PUFFLE_LINK"`,
      env: { PUFFLE_FILE: path, PUFFLE_TYPE: contentType, PUFFLE_LINK: linkFile }
    }));
  } catch (cause) {
    // The claim is already made, so it is settled even when the computer could
    // not run the send: otherwise a replaced file stays hidden and its space
    // held until the claim expires. The computer's own error is what to report.
    await target.finish().catch(() => undefined);
    throw cause;
  }
  let file: File;
  try {
    file = await target.finish();
  } catch (cause) {
    if (sent.exitCode === 0) throw cause;
    if (sent.exitCode === CURL_TIMED_OUT) {
      return {
        ok: false,
        reason: `Sending ${path} took longer than ${String(Math.floor(budget / 60))} minutes, the most one save from the computer may take, so nothing was saved. Compress it or split it into smaller files and save those.`
      };
    }
    return { ok: false, reason: `The computer could not send ${path}: ${scrubbed(`${sent.stderr}\n${sent.stdout}`, url) || `exit ${String(sent.exitCode)}`}` };
  }
  return { ok: true, file, path };
}

/** Seconds the send may take: up to the claim's expiry, less time to finish it. */
export function sendBudgetSeconds(expiresAt: string | undefined, now = Date.now()): number {
  const expires = expiresAt === undefined ? Number.NaN : Date.parse(expiresAt);
  if (!Number.isFinite(expires)) return DEFAULT_SEND_SECONDS;
  return Math.max(60, Math.floor((expires - now) / 1000) - FINISH_MARGIN_SECONDS);
}

/**
 * The copy downloaded a different number of bytes than the drive holds. Above
 * every exit code curl uses, so a curl failure is never read as this.
 */
const COPY_SIZE_MISMATCH = 120;

/**
 * Copies a lasting file into the computer, replacing the file at that path. It
 * lands in a new temporary file beside it first and its size is checked against
 * what was kept before it replaces anything, so a failed or short copy never
 * touches the file that was there and never leaves a half file. A directory at
 * that path is refused rather than having the copy moved inside it.
 */
export async function copyToComputer<File>(
  shell: ComputerShell,
  requestedPath: string,
  source: { file: File; url: string; size: number }
): Promise<TransferResult<File>> {
  const path = computerPath(requestedPath, shell.resolvePath?.bind(shell));
  if (path === null) return { ok: false, reason: "Give the path in the computer to copy the file to." };
  const fetched = await withLinkFile(shell, source.url, (linkFile) => shell.run({
    command: [
      DELETE_LINK_ON_EXIT,
      'if [ -d "$PUFFLE_FILE" ]; then echo "$PUFFLE_FILE is a directory; give a file path" >&2; exit 4; fi',
      'dir=$(dirname -- "$PUFFLE_FILE") && mkdir -p -- "$dir" && part=$(mktemp "$dir/.puffle-copy.XXXXXXXX") || exit 1',
      `curl -fsS --retry 2 --max-time ${TRANSFER_SECONDS} -o "$part" -K "$PUFFLE_LINK" || { status=$?; rm -f -- "$part"; exit $status; }`,
      'got=$(stat -c %s -- "$part") || { rm -f -- "$part"; exit 1; }',
      `if [ "$got" != "$PUFFLE_SIZE" ]; then rm -f -- "$part"; echo "$got"; exit ${String(COPY_SIZE_MISMATCH)}; fi`,
      'chmod 644 "$part" && mv -fT -- "$part" "$PUFFLE_FILE" || { status=$?; rm -f -- "$part"; exit $status; }',
      'echo "$got"'
    ].join("\n"),
    env: { PUFFLE_FILE: path, PUFFLE_LINK: linkFile, PUFFLE_SIZE: String(source.size) }
  }));
  const reported = Number(fetched.stdout.trim().split("\n").pop());
  if (fetched.exitCode === COPY_SIZE_MISMATCH) {
    return {
      ok: false,
      reason: `The download was ${String(reported)} bytes but the file is ${String(source.size)}, so ${path} was left as it was. Copy it again.`
    };
  }
  if (fetched.exitCode !== 0) {
    return { ok: false, reason: `The computer could not fetch the file: ${scrubbed(`${fetched.stderr}\n${fetched.stdout}`, source.url) || `exit ${String(fetched.exitCode)}`}` };
  }
  if (reported !== source.size) {
    return { ok: false, reason: `The copy at ${path} is ${String(reported)} bytes but the file is ${String(source.size)}. Copy it again.` };
  }
  return { ok: true, file: source.file, path };
}
