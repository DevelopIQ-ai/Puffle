import { DEFAULT_PUFFLE_MODEL, attachmentValidationError, getTenant, withTenantDatabase } from "@puffle/memory";
import type { SessionAuthContext } from "eve/context";
import { memberModelSelection } from "./model-choice.ts";
import { memberId, requireOrgCaller } from "./org.ts";

/** A policy rejection that the Eve channel can return without dispatching a turn. */
export class AttachmentAdmissionError extends Error {}

/** Returns the first unsupported file-part explanation in an AI SDK user message. */
export function attachmentErrorForMessage(model: string, message: unknown): string | null {
  if (!Array.isArray(message)) return null;
  for (const part of message) {
    if (typeof part !== "object" || part === null) continue;
    const candidate = part as { type?: unknown; mediaType?: unknown };
    if (candidate.type === "file" && typeof candidate.mediaType === "string") {
      const error = attachmentValidationError(model, candidate.mediaType);
      if (error !== null) return error;
    }
    const nested = attachmentErrorForMessage(model, (part as { content?: unknown }).content);
    if (nested !== null) return nested;
  }
  return null;
}

function hasFilePart(message: unknown): boolean {
  return Array.isArray(message) && message.some((part) =>
    typeof part === "object" && part !== null && (part as { type?: unknown }).type === "file"
  );
}

/** Validates an Eve send body after route authentication and before Eve dispatches it. */
export async function validateEveRequestAttachments(request: Request, principal: SessionAuthContext): Promise<void> {
  // A client that aborts mid-upload (e.g. a page reload) leaves the body
  // disturbed, so even cloning it throws; Eve's own body parse then reports the
  // failure instead of this check.
  let body: { message?: unknown } | null;
  try {
    body = await request.clone().json() as { message?: unknown } | null;
  } catch {
    return;
  }
  if (body === null || !hasFilePart(body.message)) return;
  const caller = requireOrgCaller({ session: { auth: { current: principal } } });
  const tenant = await getTenant(caller.orgId);
  if (tenant === null) throw new AttachmentAdmissionError("This workspace is not available.");
  const selection = await withTenantDatabase(tenant.postgresUrl, () =>
    memberModelSelection(caller.orgId, memberId(caller))
  );
  const model = selection.model ?? DEFAULT_PUFFLE_MODEL;
  const error = attachmentErrorForMessage(model, body.message);
  if (error !== null) throw new AttachmentAdmissionError(error);
}
