export interface ClerkEmailAddress {
  id: string;
  email_address: string;
  verification?: { status?: string } | null;
}

export interface ClerkUserIdentity {
  id: string;
  primary_email_address_id?: string | null;
  email_addresses?: ClerkEmailAddress[];
  first_name?: string | null;
  last_name?: string | null;
  username?: string | null;
}

interface ClerkSdkEmailIdentity {
  primaryEmailAddressId: string | null;
  emailAddresses: Array<{
    id: string;
    emailAddress: string;
    verification?: { status?: string } | null;
  }>;
}

/**
 * The user's primary address once clerk has verified it, lowercased, or null.
 * An unverified address proves nothing: anyone can type someone else's.
 */
export function verifiedPrimaryEmail(user: ClerkUserIdentity | ClerkSdkEmailIdentity): string | null {
  // SDK resources use camelCase; webhook and REST payloads use snake_case.
  const primary = "emailAddresses" in user
    ? user.emailAddresses.find((email) => email.id === user.primaryEmailAddressId)
    : user.email_addresses?.find((email) => email.id === user.primary_email_address_id);
  if (primary?.verification?.status !== "verified") return null;
  const address = "emailAddress" in primary ? primary.emailAddress : primary.email_address;
  const email = address.trim().toLowerCase();
  return /^[^@\s]+@[^@\s.]+(\.[^@\s.]+)+$/.test(email) ? email : null;
}

const INTERNAL_ACCESS_DOMAIN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/**
 * Email domains whose verified primary address grants internal access, read
 * from `PUFFLE_INTERNAL_ACCESS_DOMAINS` (comma-separated). A deployment sets
 * its own staff domain here; it defaults to Puffle's. Entries that are not
 * valid hostnames are dropped rather than matched.
 */
export function internalAccessDomains(env: NodeJS.ProcessEnv = process.env): string[] {
  const configured = env.PUFFLE_INTERNAL_ACCESS_DOMAINS?.trim() || "puffle.ai";
  return configured.split(",").map((domain) => domain.trim().toLowerCase()).filter((domain) => INTERNAL_ACCESS_DOMAIN.test(domain));
}

/** Only a verified primary address on an internal-access domain grants internal access. */
export function hasInternalAccessEmail(user: ClerkUserIdentity, env: NodeJS.ProcessEnv = process.env): boolean {
  const email = verifiedPrimaryEmail(user);
  return email !== null && internalAccessDomains(env).some((domain) => email.endsWith(`@${domain}`));
}
