const TYPE_BY_EXTENSION = new Map<string, string>([
  ["csv", "text/csv"],
  ["json", "application/json"],
  ["pdf", "application/pdf"],
  ["txt", "text/plain"],
  ["tsv", "text/tab-separated-values"],
  ["xls", "application/vnd.ms-excel"],
  ["xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  ["zip", "application/zip"]
]);

/** Same ceiling as a source attachment, but bytes never enter Eve history. */
export const DELIVERED_FILE_BYTE_LIMIT = 25 * 1024 * 1024;

export interface FileReader {
  readBinaryFile(options: { path: string }): PromiseLike<Uint8Array | null>;
  resolvePath?(path: string): string;
}

export interface DeliverableFile {
  readonly path: string;
  readonly filename: string;
  readonly mediaType: string;
  readonly bytes: Uint8Array;
}

export type ReadDeliverableFileResult = ({ readonly ok: true } & DeliverableFile) | { readonly ok: false; readonly reason: string };

function filenameOf(path: string): string {
  return path.split("/").filter((part) => part.length > 0).at(-1) ?? path;
}

function validFilename(value: string): boolean {
  return value.length > 0 && value.length <= 255 && !/[\\/\0]/u.test(value) && !/^[. ]+$/u.test(value);
}

function mediaTypeOf(filename: string): string {
  const dot = filename.lastIndexOf(".");
  return dot === -1 ? "application/octet-stream" : TYPE_BY_EXTENSION.get(filename.slice(dot + 1).toLowerCase()) ?? "application/octet-stream";
}

/** Read a finished sandbox file without allowing its bytes into the model context. */
export async function readDeliverableFile(
  sandbox: FileReader,
  path: string,
  requestedFilename?: string
): Promise<ReadDeliverableFileResult> {
  const filename = requestedFilename ?? filenameOf(path);
  if (!validFilename(filename)) return { ok: false, reason: "Give the file a normal filename without path separators." };
  const resolved = sandbox.resolvePath?.(path) ?? path;
  const bytes = await sandbox.readBinaryFile({ path: resolved });
  if (bytes === null || bytes.byteLength === 0) return { ok: false, reason: `There is no readable file at ${path}.` };
  if (bytes.byteLength > DELIVERED_FILE_BYTE_LIMIT) {
    return { ok: false, reason: `That file is larger than ${String(DELIVERED_FILE_BYTE_LIMIT / (1024 * 1024))}MB.` };
  }
  return { ok: true, path: resolved, filename, mediaType: mediaTypeOf(filename), bytes };
}
