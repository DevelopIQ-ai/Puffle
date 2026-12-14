import { invalidateQueries } from "./query-cache";

/**
 * Sign-ins this tab saw finish outside Plugins, such as on a chat's connect
 * card. Plugins compares this count with the one its shown accounts were read
 * under: when they differ, those accounts may still say "Connect" for an app
 * that is now connected, so it gives no verdict until its next read answers.
 * Other connection writes, such as approving a tool call, only drop the cache;
 * they cannot turn a connected app into an unconnected one, so they do not count.
 */
let accountChanges = 0;

/** A sign-in finished outside Plugins: drop the cached accounts and mark the shown ones stale. */
export function announceAccountChange(): void {
  accountChanges += 1;
  invalidateQueries("connections");
}

/** How many sign-ins this tab has seen finish outside Plugins. */
export function accountChangeCount(): number {
  return accountChanges;
}
