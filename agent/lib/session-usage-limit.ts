import type { SessionUsageLimit } from "eve";

/**
 * A workspace's chats and agents keep one session for weeks, so a lifetime
 * usage cutoff would eventually stop an unattended agent with a card nobody
 * can answer. Spend is bounded by managed-model billing instead. Puffle has no
 * authored subagents, which would otherwise inherit this policy.
 */
export const sessionUsageLimit: SessionUsageLimit = () => false;
