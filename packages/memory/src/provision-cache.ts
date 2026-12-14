/**
 * Memory package sets this process provisioned recently. Every turn and every
 * console request provisions, and after the first success the answer is
 * always "nothing missing", so a recent success skips the existence read.
 * A delete from the seeded tables in this process forgets every entry, and
 * the window bounds how long a delete made elsewhere leaves an index
 * unseeded here.
 */
const PROVISIONED_PACKAGES_MS = 10 * 60_000;
const PROVISIONED_PACKAGES_MAX = 2_000;
const provisionedPackages = new Map<string, number>();

export function recentlyProvisioned(key: string): boolean {
  const done = provisionedPackages.get(key);
  return done !== undefined && Date.now() - done <= PROVISIONED_PACKAGES_MS;
}

export function rememberProvisioned(key: string): void {
  provisionedPackages.delete(key);
  if (provisionedPackages.size >= PROVISIONED_PACKAGES_MAX) {
    const oldest = provisionedPackages.keys().next().value;
    if (oldest !== undefined) provisionedPackages.delete(oldest);
  }
  provisionedPackages.set(key, Date.now());
}

/** Called for every tenant write: a delete of seeded rows forgets every entry. */
export function forgetProvisionedAfterWrite(sql: string): void {
  if (provisionedPackages.size === 0) return;
  if (/\b(delete|truncate)\b/iu.test(sql) && /\bmemory_(files|revisions)\b/iu.test(sql)) provisionedPackages.clear();
}
