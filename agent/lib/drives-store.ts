import { randomUUID } from "node:crypto";
import { query, transaction } from "@puffle/memory";
import {
  SIGNED_URL_SECONDS,
  arrivalIdForBlobKey,
  blobKey,
  deleteBlob,
  getBlob,
  putBlob,
  signedUrl,
  storedBlob
} from "./drive-blobs.ts";

/**
 * Drives, per org. A drive is a place files live plus a statement about who may
 * reach them, which is what tells it apart from memory: memory is the
 * workspace's and every chat reads it, while a drive is reached only by the
 * member who owns it and the people it was shared with.
 *
 * A drive holds real files of any type, so the bytes are objects in the
 * deployment's bucket and the tenant database holds the name, the permission and
 * the fact of them. Nothing about a drive file is memory: it is never indexed,
 * never injected and never swept, because it belongs to whoever was given it
 * rather than to the workspace.
 *
 * Every function here takes both the org and the member asking, and no read or
 * write happens before that member's access to that drive has been looked up.
 * A function that took only an org would be a function that crosses members.
 */

export const DRIVE_NAME_LIMIT = 120;
/** Ten gigabytes, per file and per drive. */
export const DRIVE_BYTES_LIMIT = 10 * 1024 ** 3;
export const DRIVE_FILES_PER_DRIVE = 10_000;
/** What puffle will read into a turn. Bigger files it works on in the sandbox. */
export const DRIVE_INLINE_LIMIT = 1024 * 1024;
const DRIVE_FILE_NAME_LIMIT = 255;
const DRIVE_PATH_LIMIT = 1024;
const DRIVE_ID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export const ORGANIZATION_DRIVE_NAME = "Organization";
export const PERSONAL_DRIVE_NAME = "My drive";

export class DriveValidationError extends Error {}
/** Asked for a drive this member was never given. Never says whether it exists. */
export class DriveAccessError extends Error {}

export type DriveKind = "personal" | "shared" | "organization";
/** What a member may do here. Owner is the only role that may share or close it. */
export type DriveRole = "owner" | "editor" | "viewer";

export interface DriveMember {
  memberId: string;
  role: Exclude<DriveRole, "owner">;
  grantedBy: string;
  createdAt: string;
}

export interface Drive {
  id: string;
  kind: DriveKind;
  name: string;
  ownerMemberId: string | null;
  /** The asking member's own access, which is why a drive is never listed without one. */
  role: DriveRole;
  fileCount: number;
  /** What its files add up to, against the ten gigabytes a drive holds. */
  bytes: number;
  bytesLimit: number;
  createdAt: string;
  updatedAt: string;
}

export interface DriveFile {
  /** The name inside the drive, which is the name of the file that was uploaded. */
  name: string;
  size: number;
  contentType: string;
  uploadedBy: string;
  /** Names this arrival without exposing its bucket key: a re-upload under the same name mints a new one. */
  arrivalId: string;
  updatedAt: string;
}

/** A file being uploaded: where the browser sends the bytes, and until when. */
export interface DriveUpload {
  name: string;
  url: string;
  contentType: string;
  expiresAt: string;
  /** This claim's own arrival, so finishing it can never settle a later claim on the same name. */
  arrivalId: string;
}

interface DriveFileRow {
  name: string;
  blob_key: string;
  size: string;
  content_type: string;
  uploaded_by: string;
  origin: string;
  updated_at: Date;
}

interface DriveRow {
  drive_id: string;
  kind: DriveKind;
  name: string;
  owner_member_id: string | null;
  created_at: Date;
  updated_at: Date;
}

function requiredMemberId(memberId: string): string {
  if (typeof memberId !== "string" || memberId.trim().length === 0) {
    throw new DriveValidationError("A drive needs to know who is asking.");
  }
  return memberId.trim();
}

function requiredName(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new DriveValidationError("A drive needs a name.");
  }
  const name = value.trim().replace(/\s+/g, " ");
  if (name.length > DRIVE_NAME_LIMIT) {
    throw new DriveValidationError(`A drive name must be at most ${DRIVE_NAME_LIMIT} characters.`);
  }
  return name;
}

/**
 * The name a file keeps inside its drive. An uploaded file is named by whoever
 * made it, so spaces and accents are ordinary and only the dangerous shapes are
 * refused: a segment that climbs out of the drive, an absolute path, a control
 * character. The name never reaches the bucket as a key, so it cannot escape
 * anything there either.
 */
function fileName(value: unknown): string {
  if (typeof value !== "string") throw new DriveValidationError("A file needs a name.");
  const trimmed = value.trim().replace(/^\/+/, "");
  const segments = trimmed.split("/");
  const ok =
    trimmed.length > 0 &&
    trimmed.length <= DRIVE_PATH_LIMIT &&
    !/[\u0000-\u001f\u007f\\]/.test(trimmed) &&
    segments.every(
      (segment) =>
        segment.length > 0 &&
        segment.length <= DRIVE_FILE_NAME_LIMIT &&
        segment !== "." &&
        segment !== ".." &&
        segment.trim() === segment
    );
  if (!ok) {
    throw new DriveValidationError(
      "A file name cannot be empty, climb out of the drive with .., or hold control characters."
    );
  }
  return trimmed;
}

function fileSize(value: unknown): number {
  const size = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(size) || size < 0) throw new DriveValidationError("A file needs a size.");
  if (size > DRIVE_BYTES_LIMIT) throw new DriveValidationError(`A file must be at most ${gigabytes()}.`);
  return size;
}

function contentType(value: unknown): string {
  if (typeof value !== "string" || value.trim().length === 0) return "application/octet-stream";
  const type = value.trim();
  if (type.length > 120 || !/^[\w.+-]+\/[\w.+-]+(;[ \w.+=-]+)?$/.test(type)) {
    throw new DriveValidationError("That is not a content type.");
  }
  return type;
}

function gigabytes(): string {
  return `${DRIVE_BYTES_LIMIT / 1024 ** 3} GB`;
}

function driveId(value: unknown): string {
  if (typeof value !== "string" || !DRIVE_ID_PATTERN.test(value)) {
    throw new DriveValidationError("That is not a drive.");
  }
  return value;
}

function isDuplicate(cause: unknown): boolean {
  return typeof cause === "object" && cause !== null && "code" in cause && cause.code === "23505";
}

function projected(row: DriveRow, role: DriveRole, used: DriveUsage): Drive {
  return {
    id: row.drive_id,
    kind: row.kind,
    name: row.name,
    ownerMemberId: row.owner_member_id,
    role,
    fileCount: used.files,
    bytes: used.bytes,
    bytesLimit: DRIVE_BYTES_LIMIT,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString()
  };
}

const EMPTY: DriveUsage = { bytes: 0, files: 0 };

interface DriveUsage {
  bytes: number;
  files: number;
}

/**
 * A claim only holds for as long as the url that fed it: once that url is dead
 * the upload cannot arrive any more, so the claim stops counting rather than
 * holding space and a file count nobody can see or delete.
 */
const LIVE_CLAIM = `(state = 'stored' OR updated_at > now() - make_interval(secs => ${SIGNED_URL_SECONDS}))`;

/**
 * How long a replaced file's bytes outlive the replacement: a run queued for
 * that arrival still reads what it triggered on once it starts, instead of
 * finding only the newer upload under the name.
 */
const SUPERSEDED_BLOB_SECONDS = 24 * 3600;

/**
 * The file an upload replaced, kept for the runs already queued on its
 * arrival rather than deleted at the moment the name moved on.
 */
async function retainArrival(
  orgId: string,
  driveId: string,
  name: string,
  key: string,
  size: number,
  contentType: string,
  uploadedBy: string
): Promise<void> {
  await query(
    `INSERT INTO console_drive_blob_gc
       (org_id, drive_id, name, blob_key, arrival_id, size, content_type, uploaded_by, delete_after)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now() + make_interval(secs => ${SUPERSEDED_BLOB_SECONDS}))
     ON CONFLICT (org_id, blob_key) DO NOTHING`,
    [orgId, driveId, name, key, arrivalIdForBlobKey(key), size, contentType, uploadedBy]
  );
  // Retained copies get the same bound the drive's live files get, so round
  // after round of replacements cannot quietly fill the bucket: the oldest
  // arrival past the bound gives its copy up first.
  const held = await query<{ blob_key: string; size: string }>(
    `SELECT blob_key, size FROM console_drive_blob_gc
     WHERE org_id = $1 AND drive_id = $2 ORDER BY created_at`,
    [orgId, driveId]
  );
  let retainedBytes = held.reduce((sum, row) => sum + Number(row.size), 0);
  for (const row of held) {
    if (retainedBytes <= DRIVE_BYTES_LIMIT) break;
    if (await forgetArrival(orgId, row.blob_key)) retainedBytes -= Number(row.size);
  }
}

/**
 * One retained copy dropped: its blob first and its row only once the bucket
 * took the delete, since losing the row first would strand bytes nothing can
 * find again.
 */
async function forgetArrival(orgId: string, key: string): Promise<boolean> {
  await deleteBlob(key);
  await query("DELETE FROM console_drive_blob_gc WHERE org_id = $1 AND blob_key = $2", [orgId, key]);
  return true;
}

/**
 * The file a landing upload replaced moves to the retained copies, best effort:
 * a copy that cannot be kept must never keep the arrival's run from firing, so
 * this swallows its own failure after logging. Facts the claim never recorded
 * (a claim from before the columns existed) come back from the bucket; when the
 * bytes are already gone, nothing is retained.
 */
async function retainPrevious(
  orgId: string,
  driveId: string,
  name: string,
  previous: { key: string; size: string | null; contentType: string | null; uploadedBy: string | null }
): Promise<void> {
  try {
    let size = previous.size === null ? NaN : Number(previous.size);
    let contentType = previous.contentType;
    if (!Number.isSafeInteger(size) || contentType === null) {
      const arrived = await storedBlob(previous.key);
      if (arrived === null) return;
      if (!Number.isSafeInteger(size)) size = arrived.size;
      contentType ??= arrived.contentType;
    }
    await retainArrival(orgId, driveId, name, previous.key, size, contentType, previous.uploadedBy ?? "");
  } catch (cause) {
    console.error("replaced drive blob could not be retained", { orgId, key: previous.key, cause });
  }
}

/**
 * Retained arrivals past their day, deleted for real. Runs beside the expired
 * claims' settle so it is swept by the same drive reads and writes.
 */
async function sweepRetained(orgId: string, driveIds: readonly string[]): Promise<void> {
  if (driveIds.length === 0) return;
  const stale = await query<{ blob_key: string }>(
    `SELECT blob_key FROM console_drive_blob_gc
     WHERE org_id = $1 AND drive_id = ANY($2::uuid[]) AND delete_after <= now()`,
    [orgId, driveIds]
  );
  for (const row of stale) {
    try {
      await forgetArrival(orgId, row.blob_key);
    } catch (cause) {
      // The row stays for the next sweep: losing it would leave the blob
      // nobody's to delete.
      console.error("retained drive blob could not be deleted", { orgId, key: row.blob_key, cause });
    }
  }
}

/** The retained copy of one arrival, when the name has since moved on. */
async function retainedRow(
  orgId: string,
  driveId: string,
  name: string,
  arrivalId: string
): Promise<DriveFileRow | null> {
  // The name has to still exist: a retained copy of a deleted file is never
  // readable, however the delete and a racing replacement interleaved.
  const rows = await query<DriveFileRow & { delete_after: Date }>(
    `SELECT name, blob_key, size, content_type, uploaded_by, created_at AS updated_at FROM console_drive_blob_gc
     WHERE org_id = $1 AND drive_id = $2 AND name = $3 AND arrival_id = $4 AND delete_after > now()
       AND EXISTS (
         SELECT 1 FROM console_drive_files
         WHERE org_id = $1 AND drive_id = $2 AND name = $3
       )`,
    [orgId, driveId, name, arrivalId]
  );
  const row = rows[0];
  return row === undefined ? null : { ...row, origin: "upload" };
}

/**
 * Claims whose url has expired, settled. An upload that did arrive and lost only
 * its last call becomes the file it was meant to be, and one that never arrived
 * is dropped, giving back its space and any file it was replacing.
 */
async function settleExpired(orgId: string, driveIds: readonly string[]): Promise<void> {
  if (driveIds.length === 0) return;
  await sweepRetained(orgId, driveIds);
  const stale = await query<{
    blob_key: string;
    drive_id: string;
    name: string;
    previous_key: string | null;
    previous_size: string | null;
    previous_content_type: string | null;
    previous_uploaded_by: string | null;
  }>(
    `SELECT drive_id, name, blob_key, previous_key, previous_size, previous_content_type, previous_uploaded_by
     FROM console_drive_files
     WHERE org_id = $1 AND drive_id = ANY($2::uuid[]) AND NOT ${LIVE_CLAIM}`,
    [orgId, driveIds]
  );
  // Claims confirmed missing give their space back before any arrived claim is
  // checked against the limit: a promise for bytes that never came must not
  // cost an upload its real ones. A claim the bucket cannot describe keeps its
  // reservation and waits for the next settle, so an upload that did arrive is
  // never measured against a drive that forgot the space it already spoke for.
  const arrivedRows: { row: (typeof stale)[number]; arrived: NonNullable<Awaited<ReturnType<typeof storedBlob>>> }[] =
    [];
  for (const row of stale) {
    try {
      const arrived = await storedBlob(row.blob_key);
      if (arrived === null) {
        await abandon(orgId, row.drive_id, row.name, row.blob_key, {
          key: row.previous_key,
          size: row.previous_size,
          contentType: row.previous_content_type,
          uploadedBy: row.previous_uploaded_by
        });
        continue;
      }
      arrivedRows.push({ row, arrived });
    } catch (cause) {
      // A claim the bucket or the database cannot settle is retried on the next
      // read: an outage is not a reason to drop a file that may have arrived,
      // and one bad claim never takes the drive's whole listing down with it.
      console.error("drive upload claim could not be settled", { orgId, driveId: row.drive_id, name: row.name, cause });
    }
  }
  for (const { row, arrived } of arrivedRows) {
    try {
      // Keeping it is still keeping a file, so what arrived has to fit, exactly as
      // it would have had to fit had the upload finished the way it meant to.
      const kept = await keptIfItFits(orgId, row.drive_id, row.name, row.blob_key, arrived);
      if (kept === null) {
        await abandon(orgId, row.drive_id, row.name, row.blob_key, {
          key: row.previous_key,
          size: row.previous_size,
          contentType: row.previous_content_type,
          uploadedBy: row.previous_uploaded_by
        });
        continue;
      }
      if (row.previous_key !== null) {
        await retainPrevious(orgId, row.drive_id, row.name, {
          key: row.previous_key,
          size: row.previous_size,
          contentType: row.previous_content_type,
          uploadedBy: row.previous_uploaded_by
        });
      }
      // The stored marker on an agent's own write survives recovery too: a claim
      // interrupted before its silent finish settles here, and it still does not
      // fire the trigger of the drive it is written in.
      if (kept.origin !== "agent") await notifyFileStored(orgId, row.drive_id, kept);
    } catch (cause) {
      // A claim the bucket or the database cannot settle is retried on the next
      // read: an outage is not a reason to drop a file that may have arrived,
      // and one bad claim never takes the drive's whole listing down with it.
      console.error("drive upload claim could not be settled", { orgId, driveId: row.drive_id, name: row.name, cause });
    }
  }
}

/**
 * The claim becomes the file, if what the bucket holds fits. The size written is
 * the bucket's own, checked against the limit under the drive's lock, because a
 * signed url carries a key and a method rather than a length: what arrived can
 * be larger than what was promised, and what does not fit is not kept.
 */
async function keptIfItFits(
  orgId: string,
  driveId: string,
  name: string,
  key: string,
  arrived: { contentType: string; size: number }
): Promise<DriveFileRow | null> {
  return await transaction(async (client) => {
    await client.query("SELECT 1 FROM console_drives WHERE org_id = $1 AND drive_id = $2 FOR UPDATE", [
      orgId,
      driveId
    ]);
    const held = (
      await client.query<{ bytes: string }>(
        `SELECT coalesce(sum(greatest(size, coalesce(previous_size, 0))), 0) AS bytes
         FROM console_drive_files
         WHERE org_id = $1 AND drive_id = $2 AND name <> $3
           AND (${LIVE_CLAIM} OR previous_key IS NOT NULL OR state = 'uploading')`,
        [orgId, driveId, name]
      )
    ).rows[0];
    if (arrived.size > DRIVE_BYTES_LIMIT || Number(held?.bytes ?? 0) + arrived.size > DRIVE_BYTES_LIMIT) {
      return null;
    }
    return (
      (
        await client.query<DriveFileRow>(
          `UPDATE console_drive_files
           SET state = 'stored', size = $4, content_type = $5, previous_key = NULL,
             previous_size = NULL, previous_content_type = NULL, previous_uploaded_by = NULL, updated_at = now()
           WHERE org_id = $1 AND drive_id = $2 AND name = $3 AND state = 'uploading' AND blob_key = $6
           RETURNING name, blob_key, size, content_type, uploaded_by, origin, updated_at`,
          [orgId, driveId, name, arrived.size, arrived.contentType, key]
        )
      ).rows[0] ?? null
    );
  });
}

/**
 * How full each drive is. An upload still in flight counts, because the limit
 * has to hold against uploads that are happening rather than only against ones
 * that finished.
 */
async function usage(orgId: string, driveIds: readonly string[]): Promise<Map<string, DriveUsage>> {
  if (driveIds.length === 0) return new Map();
  const rows = await query<{ drive_id: string; bytes: string; files: string }>(
    `SELECT drive_id, coalesce(sum(greatest(size, coalesce(previous_size, 0))), 0) AS bytes, count(*) AS files
     FROM console_drive_files
     WHERE org_id = $1 AND drive_id = ANY($2::uuid[]) AND (${LIVE_CLAIM} OR previous_key IS NOT NULL)
     GROUP BY drive_id`,
    [orgId, driveIds]
  );
  const totals = new Map<string, DriveUsage>();
  for (const row of rows) totals.set(row.drive_id, { bytes: Number(row.bytes), files: Number(row.files) });
  return totals;
}

/**
 * The drives this member can reach: their own, the workspace's, and every drive
 * shared with them. Access is a row rather than an inference, so a drive nobody
 * gave them is not in this list and is not distinguishable from one that does
 * not exist.
 */
export async function listDrives(orgId: string, memberId: string): Promise<Drive[]> {
  const member = requiredMemberId(memberId);
  await ensureOrganizationDrive(orgId, member);
  await ensurePersonalDrive(orgId, member);
  const rows = await query<DriveRow & { granted_role: DriveRole | null }>(
    `SELECT drive.drive_id, drive.kind, drive.name, drive.owner_member_id, drive.created_at, drive.updated_at,
            grant_row.role AS granted_role
     FROM console_drives AS drive
     LEFT JOIN console_drive_members AS grant_row
       ON grant_row.org_id = drive.org_id AND grant_row.drive_id = drive.drive_id
       AND grant_row.member_id = $2
     WHERE drive.org_id = $1
       AND (drive.kind = 'organization' OR drive.owner_member_id = $2 OR grant_row.member_id IS NOT NULL)
     ORDER BY drive.kind, lower(drive.name)`,
    [orgId, member]
  );
  const totals = await usage(
    orgId,
    rows.map((row) => row.drive_id)
  );
  return rows.map((row) =>
    projected(row, roleFor(row, row.granted_role, member), totals.get(row.drive_id) ?? EMPTY)
  );
}

/**
 * What this member may do with this drive. The organization drive is the
 * workspace's, so every member of it writes there; anything else is the owner's
 * grant or nothing at all.
 */
function roleFor(
  row: Pick<DriveRow, "kind" | "owner_member_id">,
  granted: DriveRole | null,
  memberId: string
): DriveRole {
  if (row.kind === "organization") return "editor";
  if (row.owner_member_id === memberId) return "owner";
  if (granted === "editor" || granted === "viewer") return granted;
  return "viewer";
}

/** The drive plus this member's access, or null when they were never given it. */
export async function getDrive(orgId: string, memberId: string, id: string): Promise<Drive | null> {
  const member = requiredMemberId(memberId);
  const rows = await query<DriveRow & { granted_role: DriveRole | null }>(
    `SELECT drive.drive_id, drive.kind, drive.name, drive.owner_member_id, drive.created_at, drive.updated_at,
            grant_row.role AS granted_role
     FROM console_drives AS drive
     LEFT JOIN console_drive_members AS grant_row
       ON grant_row.org_id = drive.org_id AND grant_row.drive_id = drive.drive_id
       AND grant_row.member_id = $3
     WHERE drive.org_id = $1 AND drive.drive_id = $2
       AND (drive.kind = 'organization' OR drive.owner_member_id = $3 OR grant_row.member_id IS NOT NULL)`,
    [orgId, driveId(id), member]
  );
  const row = rows[0];
  if (row === undefined) return null;
  const totals = await usage(orgId, [row.drive_id]);
  return projected(row, roleFor(row, row.granted_role, member), totals.get(row.drive_id) ?? EMPTY);
}

/** The drive, or a refusal saying only that this member cannot reach it. */
async function requireDrive(orgId: string, memberId: string, id: string, write: boolean): Promise<Drive> {
  const drive = await getDrive(orgId, memberId, id);
  if (drive === null) throw new DriveAccessError("That drive is not shared with you.");
  if (write && drive.role === "viewer") throw new DriveAccessError("You have read-only access to that drive.");
  return drive;
}

async function insertDrive(
  orgId: string,
  kind: DriveKind,
  name: string,
  ownerMemberId: string | null
): Promise<DriveRow | null> {
  const rows = await query<DriveRow>(
    `INSERT INTO console_drives (org_id, drive_id, kind, name, owner_member_id, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, now(), now())
     ON CONFLICT DO NOTHING
     RETURNING drive_id, kind, name, owner_member_id, created_at, updated_at`,
    [orgId, randomUUID(), kind, name, ownerMemberId]
  );
  return rows[0] ?? null;
}

/**
 * The workspace's own drive, opening it the first time anybody looks. There is
 * exactly one per org and the database is what says so, so two members looking
 * at the same moment do not end up with two of them.
 */
export async function ensureOrganizationDrive(orgId: string, memberId: string): Promise<Drive> {
  requiredMemberId(memberId);
  const read = async (): Promise<DriveRow | null> => {
    const rows = await query<DriveRow>(
      `SELECT drive_id, kind, name, owner_member_id, created_at, updated_at
       FROM console_drives WHERE org_id = $1 AND kind = 'organization'`,
      [orgId]
    );
    return rows[0] ?? null;
  };
  const row =
    (await read()) ?? (await insertDrive(orgId, "organization", ORGANIZATION_DRIVE_NAME, null)) ?? (await read());
  if (row === null) throw new DriveValidationError("The organization drive could not be opened.");
  return projected(row, "editor", EMPTY);
}

/** This member's own drive, opening it the first time they look for it. */
export async function ensurePersonalDrive(orgId: string, memberId: string): Promise<Drive> {
  const member = requiredMemberId(memberId);
  const existing = await query<DriveRow>(
    `SELECT drive_id, kind, name, owner_member_id, created_at, updated_at
     FROM console_drives WHERE org_id = $1 AND kind = 'personal' AND owner_member_id = $2`,
    [orgId, member]
  );
  const found = existing[0];
  if (found !== undefined) return projected(found, "owner", EMPTY);
  const created = await insertDrive(orgId, "personal", PERSONAL_DRIVE_NAME, member);
  if (created !== null) return projected(created, "owner", EMPTY);
  const raced = await query<DriveRow>(
    `SELECT drive_id, kind, name, owner_member_id, created_at, updated_at
     FROM console_drives WHERE org_id = $1 AND kind = 'personal' AND owner_member_id = $2`,
    [orgId, member]
  );
  const row = raced[0];
  if (row === undefined) throw new DriveValidationError("Your drive could not be opened.");
  return projected(row, "owner", EMPTY);
}

/**
 * Opens a shared drive owned by the member who asked for it. The name is the
 * idempotency key, since a tool call retried after a crash asks for the same
 * drive twice and two drives of one name is not what was asked for.
 */
export async function createSharedDrive(
  orgId: string,
  memberId: string,
  name: string
): Promise<{ drive: Drive; created: boolean }> {
  const member = requiredMemberId(memberId);
  const wanted = requiredName(name);
  const created = await insertDrive(orgId, "shared", wanted, member);
  if (created !== null) return { drive: projected(created, "owner", EMPTY), created: true };
  const existing = await query<DriveRow & { granted_role: DriveRole | null }>(
    `SELECT drive.drive_id, drive.kind, drive.name, drive.owner_member_id, drive.created_at, drive.updated_at,
            grant_row.role AS granted_role
     FROM console_drives AS drive
     LEFT JOIN console_drive_members AS grant_row
       ON grant_row.org_id = drive.org_id AND grant_row.drive_id = drive.drive_id
       AND grant_row.member_id = $3
     WHERE drive.org_id = $1 AND drive.kind = 'shared' AND lower(drive.name) = lower($2)`,
    [orgId, wanted, member]
  );
  const row = existing[0];
  if (row === undefined) throw new DriveValidationError("That drive could not be opened.");
  if (row.owner_member_id !== member && row.granted_role === null) {
    throw new DriveValidationError("Somebody else already has a drive by that name.");
  }
  return { drive: projected(row, roleFor(row, row.granted_role, member), EMPTY), created: false };
}

export async function renameDrive(
  orgId: string,
  memberId: string,
  id: string,
  name: string
): Promise<Drive> {
  const drive = await requireDrive(orgId, memberId, id, true);
  if (drive.role !== "owner") throw new DriveAccessError("Only the owner can rename a drive.");
  const wanted = requiredName(name);
  try {
    await query(
      "UPDATE console_drives SET name = $3, updated_at = now() WHERE org_id = $1 AND drive_id = $2",
      [orgId, drive.id, wanted]
    );
  } catch (cause) {
    if (isDuplicate(cause)) throw new DriveValidationError("A drive by that name is already open.");
    throw cause;
  }
  return { ...drive, name: wanted };
}

/** Closes a drive and forgets its files. The organization drive is not closable. */
export async function deleteDrive(orgId: string, memberId: string, id: string): Promise<void> {
  const drive = await requireDrive(orgId, memberId, id, true);
  if (drive.kind === "organization") throw new DriveAccessError("The organization drive cannot be closed.");
  if (drive.role !== "owner") throw new DriveAccessError("Only the owner can close a drive.");
  // The objects first: a crash between the two leaves an emptied drive its owner
  // can close again, where the other order would leave bytes in the bucket that
  // no row remembers and nobody can bill for or delete.
  const rows = await query<{ blob_key: string }>(
    "DELETE FROM console_drive_files WHERE org_id = $1 AND drive_id = $2 RETURNING blob_key",
    [orgId, drive.id]
  );
  await Promise.all(rows.map(async (row) => await deleteBlob(row.blob_key)));
  const retained = await query<{ blob_key: string }>(
    "SELECT blob_key FROM console_drive_blob_gc WHERE org_id = $1 AND drive_id = $2",
    [orgId, drive.id]
  );
  // A retained copy the bucket will not drop stops the close: the drive is the
  // only sweep path, so closing past it would strand bytes and their row.
  for (const row of retained) {
    await forgetArrival(orgId, row.blob_key);
  }
  await query("DELETE FROM console_drives WHERE org_id = $1 AND drive_id = $2", [orgId, drive.id]);
}

/** Who a drive is shared with. Only somebody who can already reach it may look. */
export async function listDriveMembers(
  orgId: string,
  memberId: string,
  id: string
): Promise<DriveMember[]> {
  const drive = await requireDrive(orgId, memberId, id, false);
  const rows = await query<{ member_id: string; role: "editor" | "viewer"; granted_by: string; created_at: Date }>(
    `SELECT member_id, role, granted_by, created_at FROM console_drive_members
     WHERE org_id = $1 AND drive_id = $2 ORDER BY created_at`,
    [orgId, drive.id]
  );
  return rows.map((row) => ({
    memberId: row.member_id,
    role: row.role,
    grantedBy: row.granted_by,
    createdAt: row.created_at.toISOString()
  }));
}

/**
 * Shares a drive with one member. Only the owner shares, and the grant is
 * written by member id rather than by name so renaming somebody in clerk does
 * not silently move their access.
 */
export async function shareDrive(
  orgId: string,
  memberId: string,
  id: string,
  withMemberId: string,
  role: "editor" | "viewer"
): Promise<DriveMember> {
  const drive = await requireDrive(orgId, memberId, id, true);
  if (drive.kind === "organization") {
    throw new DriveValidationError("Every member of the workspace already has the organization drive.");
  }
  if (drive.role !== "owner") throw new DriveAccessError("Only the owner can share a drive.");
  const target = requiredMemberId(withMemberId);
  if (target === drive.ownerMemberId) throw new DriveValidationError("That member owns this drive.");
  if (role !== "editor" && role !== "viewer") throw new DriveValidationError("A role is editor or viewer.");
  const rows = await query<{ granted_by: string; created_at: Date }>(
    `INSERT INTO console_drive_members (org_id, drive_id, member_id, role, granted_by, created_at)
     VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (org_id, drive_id, member_id) DO UPDATE SET role = excluded.role
     RETURNING granted_by, created_at`,
    [orgId, drive.id, target, role, requiredMemberId(memberId)]
  );
  const row = rows[0];
  if (row === undefined) throw new DriveValidationError("That drive could not be shared.");
  return { memberId: target, role, grantedBy: row.granted_by, createdAt: row.created_at.toISOString() };
}

/** Takes access back. The files stay; only the grant goes. */
export async function unshareDrive(
  orgId: string,
  memberId: string,
  id: string,
  withMemberId: string
): Promise<boolean> {
  const drive = await requireDrive(orgId, memberId, id, true);
  if (drive.role !== "owner") throw new DriveAccessError("Only the owner can change who a drive is shared with.");
  const rows = await query<{ member_id: string }>(
    `DELETE FROM console_drive_members WHERE org_id = $1 AND drive_id = $2 AND member_id = $3
     RETURNING member_id`,
    [orgId, drive.id, requiredMemberId(withMemberId)]
  );
  return rows.length > 0;
}

function projectedFile(row: DriveFileRow): DriveFile {
  return {
    name: row.name,
    size: Number(row.size),
    contentType: row.content_type,
    uploadedBy: row.uploaded_by,
    // The arrival's own identity, so a drive-triggered run can tell when the
    // name it triggered on has since been replaced by a newer upload.
    arrivalId: arrivalIdForBlobKey(row.blob_key),
    updatedAt: row.updated_at.toISOString()
  };
}

/** The files that finished uploading. One still in flight is not a file yet. */
export async function listDriveFiles(orgId: string, memberId: string, id: string): Promise<DriveFile[]> {
  const drive = await requireDrive(orgId, memberId, id, false);
  await settleExpired(orgId, [drive.id]);
  const rows = await query<DriveFileRow>(
    `SELECT name, blob_key, size, content_type, uploaded_by, origin, updated_at FROM console_drive_files
     WHERE org_id = $1 AND drive_id = $2 AND state = 'stored' ORDER BY name`,
    [orgId, drive.id]
  );
  return rows.map(projectedFile);
}

async function storedRow(orgId: string, driveId: string, name: string): Promise<DriveFileRow | null> {
  await settleExpired(orgId, [driveId]);
  const rows = await query<DriveFileRow>(
    `SELECT name, blob_key, size, content_type, uploaded_by, origin, updated_at FROM console_drive_files
     WHERE org_id = $1 AND drive_id = $2 AND name = $3 AND state = 'stored'`,
    [orgId, driveId, name]
  );
  return rows[0] ?? null;
}

/**
 * Which row a read means. A plain read means the file under that name now; a
 * read naming an arrival means the bytes that arrival actually was, which
 * still exists for a day even when the name has since been re-uploaded. An
 * arrival id nobody kept matches nothing, not the newer upload of the name.
 */
async function storedRowFor(
  orgId: string,
  driveId: string,
  name: string,
  arrivalId?: string
): Promise<DriveFileRow | null> {
  const row = await storedRow(orgId, driveId, name);
  if (arrivalId === undefined || (row !== null && arrivalIdForBlobKey(row.blob_key) === arrivalId)) {
    return row;
  }
  return await retainedRow(orgId, driveId, name, arrivalId);
}

/**
 * Where the browser should send a file's bytes. The space is claimed here, in a
 * row, before any byte is sent: two uploads racing against the last gigabyte of
 * a drive would otherwise both be told there was room. The url is signed for
 * that one key and that one method, so it grants nothing else, and it is minted
 * only after this member's write access has been looked up.
 */
export async function startDriveUpload(
  orgId: string,
  memberId: string,
  id: string,
  name: string,
  size: number,
  type: string,
  options?: { origin?: "upload" | "agent" }
): Promise<DriveUpload> {
  const drive = await requireDrive(orgId, memberId, id, true);
  await settleExpired(orgId, [drive.id]);
  // An `agent` claim never fires drive triggers, even when a later read settles
  // it because the finish was interrupted.
  const claimed = await claim(orgId, requiredMemberId(memberId), drive, name, size, type, options?.origin ?? "upload");
  if (claimed.superseded !== undefined) {
    try {
      await deleteBlob(claimed.superseded);
    } catch (cause) {
      // The bucket's copy of a claim that never settled: leaving it costs a
      // few orphaned bytes, deleting it is not worth failing the upload over.
      console.error("superseded drive claim blob could not be deleted", { orgId, key: claimed.superseded, cause });
    }
  }
  return {
    name: claimed.name,
    url: await signedUrl("PUT", claimed.key, { contentType: claimed.contentType, maxBytes: size }),
    contentType: claimed.contentType,
    expiresAt: new Date(Date.now() + SIGNED_URL_SECONDS * 1000).toISOString(),
    arrivalId: arrivalIdForBlobKey(claimed.key)
  };
}

/**
 * The row that claims a name, its space and its key, before any byte exists.
 *
 * All of it inside one transaction that locks the drive first, because the whole
 * point of a limit is what happens at the edge: two uploads reading the same
 * usage a millisecond apart would both find room for the last gigabyte and the
 * drive would end up holding eleven.
 */
async function claim(
  orgId: string,
  memberId: string,
  drive: Drive,
  name: string,
  size: number,
  type: string,
  origin = "upload"
): Promise<{ contentType: string; key: string; name: string; superseded?: string }> {
  const wanted = fileName(name);
  const bytes = fileSize(size);
  const mediaType = contentType(type);
  const key = blobKey(orgId, drive.id);
  return await transaction(async (client) => {
    await client.query("SELECT 1 FROM console_drives WHERE org_id = $1 AND drive_id = $2 FOR UPDATE", [
      orgId,
      drive.id
    ]);
    // A claim that cannot settle yet still holds its space: whatever the claim
    // ends up as, the bigger of what it promised and what it replaced. Settle
    // just ran, so a claim still uploading here is one the bucket could not
    // resolve: its bytes may have arrived, so it counts against the limit
    // rather than letting an outage stack uploads past it.
    const held = (
      await client.query<{ bytes: string; files: string }>(
        `SELECT coalesce(sum(greatest(size, coalesce(previous_size, 0))), 0) AS bytes, count(*) AS files
         FROM console_drive_files
         WHERE org_id = $1 AND drive_id = $2 AND name <> $3
           AND (${LIVE_CLAIM} OR previous_key IS NOT NULL OR state = 'uploading')`,
        [orgId, drive.id, wanted]
      )
    ).rows[0];
    // A replacement does not release the space of the file it is replacing while
    // it is in flight: that file comes back if the replacement never arrives, so
    // handing its space to somebody else would put the drive over its limit.
    const replaced = Number(
      (
        await client.query<{ bytes: string }>(
          `SELECT coalesce(max(greatest(size, coalesce(previous_size, 0))), 0) AS bytes
           FROM console_drive_files
           WHERE org_id = $1 AND drive_id = $2 AND name = $3 AND (${LIVE_CLAIM} OR previous_key IS NOT NULL)`,
          [orgId, drive.id, wanted]
        )
      ).rows[0]?.bytes ?? 0
    );
    if (Number(held?.files ?? 0) + 1 > DRIVE_FILES_PER_DRIVE) {
      throw new DriveValidationError(`A drive holds at most ${DRIVE_FILES_PER_DRIVE} files.`);
    }
    const reserved = Math.max(bytes, replaced);
    if (Number(held?.bytes ?? 0) + reserved > DRIVE_BYTES_LIMIT) {
      throw new DriveValidationError(`A drive holds at most ${gigabytes()}, and that file does not fit.`);
    }
    // The claim this one displaces keeps its own secret: the previous_key chain
    // always names the last file the drive actually held, so an unsettled
    // claim in between is never mistaken for a file it replaced. Its blob is
    // deleted below, outside the lock.
    const superseded = (
      await client.query<{ blob_key: string }>(
        `SELECT blob_key FROM console_drive_files
         WHERE org_id = $1 AND drive_id = $2 AND name = $3 AND state = 'uploading'`,
        [orgId, drive.id, wanted]
      )
    ).rows[0]?.blob_key;
    await client.query(
      `INSERT INTO console_drive_files
         (org_id, drive_id, name, blob_key, size, content_type, state, previous_key, previous_size, previous_content_type, previous_uploaded_by, uploaded_by, origin, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'uploading', NULL, NULL, NULL, NULL, $7, $8, now(), now())
       ON CONFLICT (org_id, drive_id, name) DO UPDATE
         SET blob_key = excluded.blob_key, size = excluded.size, content_type = excluded.content_type,
             state = 'uploading',
             previous_key = CASE WHEN console_drive_files.state = 'uploading'
                                 THEN console_drive_files.previous_key ELSE console_drive_files.blob_key END,
             previous_size = CASE WHEN console_drive_files.state = 'uploading'
                                  THEN console_drive_files.previous_size ELSE console_drive_files.size END,
             previous_content_type = CASE WHEN console_drive_files.state = 'uploading'
                                          THEN console_drive_files.previous_content_type ELSE console_drive_files.content_type END,
             previous_uploaded_by = CASE WHEN console_drive_files.state = 'uploading'
                                         THEN console_drive_files.previous_uploaded_by ELSE console_drive_files.uploaded_by END,
             uploaded_by = excluded.uploaded_by, origin = excluded.origin, updated_at = now()`,
      [orgId, drive.id, wanted, key, bytes, mediaType, memberId, origin]
    );
    return { contentType: mediaType, key, name: wanted, superseded };
  });
}

/**
 * The upload is a file once the bucket has it, and the size recorded is the
 * bucket's rather than the browser's promise. An upload that never arrived is
 * forgotten instead of left claiming space forever.
 *
 * With `arrivalId`, only that exact claim is finished. A later upload that took
 * the same name in the meantime is left alone: its bytes may still be on the
 * way, and finishing it here would drop them or report the wrong file kept.
 */
export async function finishDriveUpload(
  orgId: string,
  memberId: string,
  id: string,
  name: string,
  options?: { notifyStored?: boolean; arrivalId?: string }
): Promise<DriveFile> {
  const drive = await requireDrive(orgId, memberId, id, true);
  const wanted = fileName(name);
  const pending = await query<{
    blob_key: string;
    previous_key: string | null;
    previous_size: string | null;
    previous_content_type: string | null;
    previous_uploaded_by: string | null;
  }>(
    `SELECT blob_key, previous_key, previous_size, previous_content_type, previous_uploaded_by
     FROM console_drive_files
     WHERE org_id = $1 AND drive_id = $2 AND name = $3 AND state = 'uploading'`,
    [orgId, drive.id, wanted]
  );
  const claimed = pending[0];
  const mine = (key: string) => options?.arrivalId === undefined || arrivalIdForBlobKey(key) === options.arrivalId;
  if (claimed === undefined) {
    // No claim left to finish, so either there never was one, or reading the
    // drive settled it first and the file is already there: say so, rather than
    // failing a call whose work is done.
    const settled = await storedRow(orgId, drive.id, wanted);
    if (settled === null) throw new DriveValidationError("That upload was not started here.");
    if (!mine(settled.blob_key)) throw new DriveValidationError(REPLACED_WHILE_SENDING);
    return projectedFile(settled);
  }
  // A newer claim on this name superseded this one, and starting it deleted
  // this one's bytes, so there is nothing of this upload left to keep.
  if (!mine(claimed.blob_key)) throw new DriveValidationError(REPLACED_WHILE_SENDING);
  const stored = await storedBlob(claimed.blob_key);
  if (stored === null) {
    await abandon(orgId, drive.id, wanted, claimed.blob_key, {
      key: claimed.previous_key,
      size: claimed.previous_size,
      contentType: claimed.previous_content_type,
      uploadedBy: claimed.previous_uploaded_by
    });
    throw new DriveValidationError("That file never arrived, so nothing was kept.");
  }
  const row = await keptIfItFits(orgId, drive.id, wanted, claimed.blob_key, stored);
  if (row === null) {
    // Either it does not fit, or settling this same claim beat this call to it,
    // in which case the file is already the drive's and saying so twice is fine.
    const settled = await storedRow(orgId, drive.id, wanted);
    if (settled !== null && settled.blob_key === claimed.blob_key) return projectedFile(settled);
    await abandon(orgId, drive.id, wanted, claimed.blob_key, {
      key: claimed.previous_key,
      size: claimed.previous_size,
      contentType: claimed.previous_content_type,
      uploadedBy: claimed.previous_uploaded_by
    });
    throw new DriveValidationError(`A drive holds at most ${gigabytes()}, and that file does not fit.`);
  }
  // The file it replaced moves to the retained copies: the runs queued on its
  // arrival still read what they triggered on until the day is out.
  if (claimed.previous_key !== null) {
    await retainPrevious(orgId, drive.id, wanted, {
      key: claimed.previous_key,
      size: claimed.previous_size,
      contentType: claimed.previous_content_type,
      uploadedBy: claimed.previous_uploaded_by
    });
  }
  if (options?.notifyStored !== false) await notifyFileStored(orgId, drive.id, row);
  return projectedFile(row);
}

const REPLACED_WHILE_SENDING =
  "Another upload took that name while this one was being sent, so this one was not kept. Save it again, or under another name.";

/**
 * A file that just became the drive's tells the agents watching it. Dispatch
 * is best effort: a trigger that cannot queue its run never fails the upload
 * that arrived, and the drive still lists the file.
 */
async function notifyFileStored(orgId: string, driveId: string, row: DriveFileRow): Promise<void> {
  try {
    const { dispatchDriveFileStored } = await import("./drive-upload-triggers.ts");
    await dispatchDriveFileStored({
      orgId,
      driveId,
      file: {
        name: row.name,
        size: Number(row.size),
        contentType: row.content_type,
        uploadedBy: row.uploaded_by,
        blobKey: row.blob_key
      }
    });
  } catch (cause) {
    console.error("drive file trigger dispatch failed", { orgId, driveId, file: row.name, cause });
  }
}

/**
 * An upload that never arrived. If it was replacing a file, that file is still
 * in the bucket and goes back to being the drive's, at whatever the row
 * remembered of it, since a failed replacement is not a way to lose a file.
 */
async function abandon(
  orgId: string,
  driveId: string,
  name: string,
  key: string,
  previous: { key: string | null; size: string | null; contentType: string | null; uploadedBy: string | null }
): Promise<void> {
  // What the row remembered of the replaced file is enough to give it back;
  // only a claim from before the row remembered asks the bucket, and a bucket
  // that cannot answer leaves the claim for the next settle rather than guess.
  let restored: { size: number; contentType: string } | null = null;
  if (previous.key !== null) {
    const size = previous.size === null ? NaN : Number(previous.size);
    if (Number.isSafeInteger(size) && size >= 0 && previous.contentType !== null) {
      restored = { size, contentType: previous.contentType };
    } else {
      try {
        restored = await storedBlob(previous.key);
      } catch (cause) {
        console.error("abandoned drive upload could not describe the file it replaced", { orgId, key: previous.key, cause });
        return;
      }
    }
  }
  const dropped =
    restored === null
      ? await query<{ name: string }>(
          `DELETE FROM console_drive_files
           WHERE org_id = $1 AND drive_id = $2 AND name = $3 AND state = 'uploading' AND blob_key = $4
           RETURNING name`,
          [orgId, driveId, name, key]
        )
      : await query<{ name: string }>(
          `UPDATE console_drive_files
           SET state = 'stored', blob_key = $5, size = $6, content_type = $7, uploaded_by = $8, previous_key = NULL,
             previous_size = NULL, previous_content_type = NULL, previous_uploaded_by = NULL, updated_at = now()
           WHERE org_id = $1 AND drive_id = $2 AND name = $3 AND state = 'uploading' AND blob_key = $4
           RETURNING name`,
          [orgId, driveId, name, key, previous.key, restored.size, restored.contentType, previous.uploadedBy ?? ""]
        );
  // If that key is no longer the claim, somebody else finished it or replaced it
  // while this was deciding to give up on it, and the row belongs to them now:
  // touching it here would leave a file whose bytes are gone.
  if (dropped.length > 0) await deleteBlob(key);
}

/**
 * A link to one file, signed for a quarter of an hour. Reading is enough: a
 * viewer downloads, and only a member with write access replaces.
 */
export async function driveFileLink(
  orgId: string,
  memberId: string,
  id: string,
  name: string,
  arrivalId?: string
): Promise<{ file: DriveFile; url: string } | null> {
  const drive = await requireDrive(orgId, memberId, id, false);
  const row = await storedRowFor(orgId, drive.id, fileName(name), arrivalId);
  if (row === null) return null;
  const file = projectedFile(row);
  return {
    file,
    url: await signedUrl("GET", row.blob_key, { contentType: file.contentType, download: file.name.split("/").pop() })
  };
}

/**
 * The bytes themselves, for a file small enough that puffle can hold it in a
 * turn. Anything larger it downloads in the sandbox from a signed link, because
 * a gigabyte in a tool result is a gigabyte in the model's context.
 */
export async function readDriveFile(
  orgId: string,
  memberId: string,
  id: string,
  name: string,
  arrivalId?: string
): Promise<{ file: DriveFile; bytes: Uint8Array } | null> {
  const drive = await requireDrive(orgId, memberId, id, false);
  const row = await storedRowFor(orgId, drive.id, fileName(name), arrivalId);
  if (row === null) return null;
  const file = projectedFile(row);
  if (file.size > DRIVE_INLINE_LIMIT) {
    throw new DriveValidationError(
      `That file is ${file.size} bytes, which is too big to read here. Ask for a link and download it instead.`
    );
  }
  const bytes = await getBlob(row.blob_key);
  return bytes === null ? null : { file, bytes };
}

/**
 * Writing a file from this process, which is how puffle puts one in a drive: it
 * has the bytes already, so there is nothing for a signed url to do.
 */
export async function writeDriveFile(
  orgId: string,
  memberId: string,
  id: string,
  name: string,
  body: Uint8Array,
  type?: string
): Promise<DriveFile> {
  const drive = await requireDrive(orgId, memberId, id, true);
  await settleExpired(orgId, [drive.id]);
  if (body.byteLength > DRIVE_INLINE_LIMIT) {
    throw new DriveValidationError(`A file written directly must be at most ${DRIVE_INLINE_LIMIT} bytes.`);
  }
  // An agent's own write does not fire drive triggers: not through this
  // finish, and not through a later lazy settle if the call is interrupted.
  // A run that saved its output into the drive it watches would queue the
  // next run forever.
  const claimed = await claim(orgId, requiredMemberId(memberId), drive, name, body.byteLength, contentType(type), "agent");
  if (claimed.superseded !== undefined) {
    try {
      await deleteBlob(claimed.superseded);
    } catch (cause) {
      console.error("superseded drive claim blob could not be deleted", { orgId, key: claimed.superseded, cause });
    }
  }
  await putBlob(claimed.key, body, claimed.contentType);
  return await finishDriveUpload(orgId, memberId, drive.id, claimed.name, { notifyStored: false });
}

/** Forgets a file. The row goes first, so a bucket that is slow to delete cannot leave it listed. */
export async function deleteDriveFile(
  orgId: string,
  memberId: string,
  id: string,
  name: string
): Promise<boolean> {
  const drive = await requireDrive(orgId, memberId, id, true);
  const wanted = fileName(name);
  // Deleting the name forgets it: the retained copies of its earlier arrivals
  // go first, since a copy that outlived the file row would stay readable to
  // the runs queued on it with nobody left to retry the cleanup.
  const retained = await query<{ blob_key: string }>(
    `SELECT blob_key FROM console_drive_blob_gc
     WHERE org_id = $1 AND drive_id = $2 AND name = $3`,
    [orgId, drive.id, wanted]
  );
  for (const copy of retained) {
    await forgetArrival(orgId, copy.blob_key);
  }
  const rows = await query<{ blob_key: string }>(
    "DELETE FROM console_drive_files WHERE org_id = $1 AND drive_id = $2 AND name = $3 RETURNING blob_key",
    [orgId, drive.id, wanted]
  );
  const row = rows[0];
  if (row === undefined) return false;
  await deleteBlob(row.blob_key);
  return true;
}
