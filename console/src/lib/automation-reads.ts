import type { Agent } from "./console-api";

/**
 * When this browser last looked at the Automations pane, so the sidebar can put
 * a dot on the row when an automation has changed since: codex dots its
 * Scheduled row the same way. Like the chat record in `chat-reads`, what
 * someone has seen is a fact about their screen, so it lives in localStorage
 * beside the screen that saw it. A browser with no record yet has seen
 * nothing marked: the first visit must not open on a dot about history.
 */
const STORAGE_KEY = "puffle:automations-seen";

export function loadAutomationsSeen(storage: Pick<Storage, "getItem">): string | null {
  const raw = storage.getItem(STORAGE_KEY);
  return typeof raw === "string" && raw.length > 0 ? raw : null;
}

export function storeAutomationsSeen(storage: Pick<Storage, "setItem">, seenAt: string): void {
  try {
    storage.setItem(STORAGE_KEY, seenAt);
  } catch {
    // A refused store loses nothing durable: the dot resets, the automations stay.
  }
}

/** The newest change across the automations, which is what opening the pane has seen. */
export function latestAutomationChange(automations: readonly Agent[]): string | null {
  let latest: string | null = null;
  for (const automation of automations) {
    if (latest === null || automation.updatedAt > latest) latest = automation.updatedAt;
  }
  return latest;
}

/**
 * Whether an automation changed after this browser last had the pane open. No
 * record reads as nothing new: a first visit's history is not news, the same
 * seeding the chat dots use.
 */
export function automationsUnseen(automations: readonly Agent[], seenAt: string | null): boolean {
  if (seenAt === null) return false;
  return automations.some((automation) => automation.updatedAt > seenAt);
}
