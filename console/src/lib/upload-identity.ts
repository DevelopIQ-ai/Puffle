export interface UploadIdentity {
  readonly organizationId: string;
  readonly userId: string;
}

export function uploadIdentityHeaders(identity?: UploadIdentity): Record<string, string> {
  return identity === undefined ? {} : {
    "x-puffle-expected-organization": identity.organizationId,
    "x-puffle-expected-user": identity.userId
  };
}

/** These headers can only refuse a verified caller, never select its tenant. */
export function uploadIdentityChanged(request: Request, caller: { clerkOrgId: string; userId: string }): boolean {
  const organization = request.headers.get("x-puffle-expected-organization");
  const user = request.headers.get("x-puffle-expected-user");
  return (organization !== null && organization !== caller.clerkOrgId) || (user !== null && user !== caller.userId);
}
