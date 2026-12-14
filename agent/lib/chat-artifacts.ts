import { createHash } from "node:crypto";
import { getChatArtifact, listChatArtifacts, writeChatArtifact, type ChatArtifact, type ChatArtifactIdentity } from "@puffle/memory";
import { localBlobStore, signedBlobRequest } from "./drive-blobs.ts";
import { DELIVERED_FILE_BYTE_LIMIT } from "./deliver-file.ts";

export { listChatArtifacts, type ChatArtifact };

export class ChatArtifactStorageError extends Error {
  constructor(readonly code: string, readonly status?: number) {
    super(code);
    this.name = "ChatArtifactStorageError";
  }
}

export function chatArtifactFailure(cause: unknown): { code: string; status?: number } {
  return cause instanceof ChatArtifactStorageError
    ? { code: cause.code, ...(cause.status === undefined ? {} : { status: cause.status }) }
    : { code: cause instanceof Error && cause.name === "TimeoutError" ? "storage_timeout" : "storage_unavailable" };
}

/** Uses the existing private Drive bucket, under a separate non-Drive prefix. */
export function chatArtifactStorageConfigured(): boolean {
  return localBlobStore() !== null || Boolean(
    process.env.PUFFLE_DRIVE_BUCKET &&
    process.env.PUFFLE_DRIVE_S3_ACCESS_KEY_ID &&
    process.env.PUFFLE_DRIVE_S3_SECRET_ACCESS_KEY
  );
}

export async function saveChatArtifact(
  identity: ChatArtifactIdentity,
  artifact: { readonly bytes: Uint8Array; readonly filename: string; readonly mediaType: string }
): Promise<void> {
  if (
    artifact.bytes.byteLength === 0 || artifact.bytes.byteLength > DELIVERED_FILE_BYTE_LIMIT ||
    artifact.filename.length === 0 || artifact.filename.length > 255 || artifact.mediaType.length === 0 || artifact.mediaType.length > 255
  ) throw new Error("invalid chat artifact");
  const digest = createHash("sha256").update(artifact.bytes).digest("hex");
  const existing = await getChatArtifact(identity);
  if (existing !== null) {
    if (
      existing.digest !== digest || existing.filename !== artifact.filename || existing.mediaType !== artifact.mediaType ||
      existing.bytes !== artifact.bytes.byteLength
    ) throw new Error("conflicting chat artifact");
    return;
  }
  const scope = createHash("sha256").update(JSON.stringify([
    identity.orgId, identity.environment, identity.sourceSessionId, identity.turnId, identity.callId
  ])).digest("hex");
  const objectKey = `orgs/${encodeURIComponent(identity.orgId)}/chat-artifacts/${scope}/${digest}`;
  const response = await signedBlobRequest("PUT", objectKey, artifact.bytes, artifact.mediaType, "chat-artifact");
  if (!response.ok) {
    await response.body?.cancel();
    throw new ChatArtifactStorageError("upload_failed", response.status);
  }
  await response.body?.cancel();
  await writeChatArtifact({ ...identity, objectKey, digest, ...artifact, bytes: artifact.bytes.byteLength });
}

export async function downloadChatArtifact(artifact: ChatArtifact): Promise<Uint8Array> {
  const response = await signedBlobRequest("GET", artifact.objectKey, undefined, undefined, "chat-artifact");
  if (!response.ok) {
    await response.body?.cancel();
    throw new ChatArtifactStorageError("download_failed", response.status);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength !== artifact.bytes || createHash("sha256").update(bytes).digest("hex") !== artifact.digest) {
    throw new ChatArtifactStorageError("integrity_mismatch");
  }
  return bytes;
}

/** Call only after the route has verified membership and the chat lineage. */
export async function loadChatArtifact(identity: ChatArtifactIdentity): Promise<(ChatArtifact & { readonly body: Uint8Array }) | null> {
  const artifact = await getChatArtifact(identity);
  return artifact === null ? null : { ...artifact, body: await downloadChatArtifact(artifact) };
}

/** Every artifact a session delivered, with its bytes, oldest first. */
export async function loadChatArtifacts(input: {
  orgId: string;
  environment: string;
  sourceSessionId: string;
}): Promise<(ChatArtifact & { readonly body: Uint8Array })[]> {
  const artifacts = await listChatArtifacts(input);
  return Promise.all(artifacts.map(async artifact => ({ ...artifact, body: await downloadChatArtifact(artifact) })));
}
