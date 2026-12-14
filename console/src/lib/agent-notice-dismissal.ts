/** A notice above an agent's composer that its member can close for good. */
export type AgentNoticeKind = "missed-schedules" | "disabled" | `last-run-failed:${string}`;

const STORAGE_KEY_PREFIX = "puffle:agent-notice-dismissed";

function storageKey(scope: string, agentId: string, kind: AgentNoticeKind): string {
  return `${STORAGE_KEY_PREFIX}:${scope}:${encodeURIComponent(agentId)}:${kind}`;
}

export function agentNoticeIsDismissed(scope: string, agentId: string, kind: AgentNoticeKind): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(storageKey(scope, agentId, kind)) === "1";
  } catch {
    return false;
  }
}

export function dismissAgentNotice(scope: string, agentId: string, kind: AgentNoticeKind): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(storageKey(scope, agentId, kind), "1");
  } catch {
    // A refused browser store leaves the notice closed until the page is reloaded.
  }
}
