import { getFileUpload, getTenant, withTenantDatabase } from "@puffle/memory";
import { MAX_ATTACHMENTS_PER_MESSAGE, parseAttachmentReferences, parseDriveFileReferences } from "./file-upload-contract.ts";
import { DriveAccessError, driveFileLink, getDrive } from "./drives-store.ts";
import { memberId } from "./org.ts";

export class FileUploadAdmissionError extends Error {
  constructor(readonly code: "attachment_unavailable" | "attachment_malformed") {
    super(code);
    this.name = "FileUploadAdmissionError";
  }
}

interface VerifiedUploadPrincipal {
  readonly principalId?: string;
  readonly principalType?: string;
  readonly attributes?: Readonly<Record<string, unknown>>;
}

export interface FileUploadAdmissionDependencies {
  readonly env?: NodeJS.ProcessEnv;
  readonly getTenant?: typeof getTenant;
  readonly withTenantDatabase?: typeof withTenantDatabase;
  readonly getFileUpload?: typeof getFileUpload;
  readonly driveFileLink?: typeof driveFileLink;
  readonly getDrive?: typeof getDrive;
}

/** Rejects forged or inaccessible references while the authenticated send is still being admitted. */
export async function validateFileUploadReferences(
  request: Request,
  principal: VerifiedUploadPrincipal | null | undefined,
  dependencies: FileUploadAdmissionDependencies = {}
): Promise<void> {
  if (principal === null || principal === undefined) return;
  const message = await requestMessage(request);
  if (message === null) return;
  let references;
  let driveFiles;
  try {
    references = parseAttachmentReferences(message).references;
    driveFiles = parseDriveFileReferences(message).files;
  } catch { throw new FileUploadAdmissionError("attachment_malformed"); }
  if (references.length === 0 && driveFiles.length === 0) return;
  if (references.length + driveFiles.length > MAX_ATTACHMENTS_PER_MESSAGE) throw new FileUploadAdmissionError("attachment_malformed");
  const env = dependencies.env ?? process.env;
  const orgId = principal.attributes?.orgId;
  if (typeof orgId !== "string" || orgId.length === 0 || typeof principal.principalId !== "string" || principal.principalId.length === 0) {
    throw new FileUploadAdmissionError("attachment_unavailable");
  }
  const findTenant = dependencies.getTenant ?? getTenant;
  const inTenant = dependencies.withTenantDatabase ?? withTenantDatabase;
  const findFile = dependencies.getFileUpload ?? getFileUpload;
  const linkDriveFile = dependencies.driveFileLink ?? driveFileLink;
  const findDrive = dependencies.getDrive ?? getDrive;
  const tenant = await findTenant(orgId);
  if (tenant === null) throw new FileUploadAdmissionError("attachment_unavailable");
  const scope = {
    orgId,
    environment: env.VERCEL_TARGET_ENV ?? env.VERCEL_ENV ?? "development",
    owner: { kind: principal.principalType === "service" ? "service" as const : "member" as const, principalId: principal.principalId }
  };
  await inTenant(tenant.postgresUrl, async () => {
    for (const reference of references) {
      const file = await findFile(scope, reference.id);
      if (file?.state !== "uploaded") throw new FileUploadAdmissionError("attachment_unavailable");
    }
    if (driveFiles.length > 0 && scope.owner.kind !== "member") throw new FileUploadAdmissionError("attachment_unavailable");
    const clerkUserId = principal.attributes?.clerkUserId;
    const ownerMemberId = memberId({
      principalId: scope.owner.principalId,
      ...(typeof clerkUserId === "string" ? { clerkUserId } : {})
    });
    for (const reference of driveFiles) {
      let drive;
      try { drive = await findDrive(orgId, ownerMemberId, reference.driveId); }
      catch (cause) {
        if (cause instanceof DriveAccessError) throw new FileUploadAdmissionError("attachment_unavailable");
        throw cause;
      }
      if (drive?.kind !== "personal" || drive.ownerMemberId !== ownerMemberId) {
        throw new FileUploadAdmissionError("attachment_unavailable");
      }
      let file;
      try { file = await linkDriveFile(orgId, ownerMemberId, reference.driveId, reference.name); }
      catch (cause) {
        if (cause instanceof DriveAccessError) throw new FileUploadAdmissionError("attachment_unavailable");
        throw cause;
      }
      if (file === null || file.file.name !== reference.name || file.file.size !== reference.bytes
        || file.file.contentType !== reference.mediaType) {
        throw new FileUploadAdmissionError("attachment_unavailable");
      }
    }
  });
}

async function requestMessage(request: Request): Promise<string | null> {
  let body: unknown;
  try { body = await request.clone().json(); } catch { return null; }
  if (typeof body !== "object" || body === null) return null;
  const message = (body as Record<string, unknown>).message;
  return typeof message === "string" ? message : null;
}
