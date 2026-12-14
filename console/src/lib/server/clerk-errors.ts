/**
 * Clerk's backend error shape, as much of it as the console reads. A refused
 * call throws an `api_response_error` carrying an HTTP status and per-entry
 * error codes.
 */

/**
 * Clerk says a resource is gone: the organization was deleted after the
 * session naming it was issued, or the member or invitation is already
 * removed. A stale reference like that is a client answer, not a deployment
 * failure.
 */
export function clerkNotFound(cause: unknown): boolean {
  if (typeof cause !== "object" || cause === null) return false;
  if ((cause as { status?: unknown }).status === 404) return true;
  const errors = (cause as { errors?: unknown }).errors;
  return Array.isArray(errors) && errors.some(
    (entry) => typeof entry === "object" && entry !== null
      && (entry as { code?: unknown }).code === "resource_not_found"
  );
}

/** An organization answer the caller can act on, with the status its route replies. */
export class OrgDirectoryError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.name = "OrgDirectoryError";
    this.status = status;
  }
}
