import { peekQuery, queryCacheScope, writeQuery } from "@/lib/query-cache";

/**
 * Whether one user turn's answer should carry the sources row. The verdict is
 * the classifier's, asked server-side once per message text and memoized here so a page
 * of settled turns costs one request per distinct question, not per message.
 * A failure hides the row rather than guessing.
 */
const verdicts = new Map<string, Promise<boolean>>();
/** Verdicts that have arrived, readable during render so a remount needs no wait. */
const settled = new Map<string, boolean>();

/** Question text is private to a workspace, so the memo is too. */
function memoKey(key: string): string {
  return `${queryCacheScope() ?? ""}\n${key}`;
}

/** The verdict for this question if it has already arrived. */
export function turnSourcesVerdict(userText: string): boolean | undefined {
  const text = userText.trim();
  if (!text) return false;
  const key = text.toLowerCase();
  return settled.get(memoKey(key)) ?? peekQuery<boolean>(["turn-sources", key]);
}

export function turnSourcesAllowed(sessionId: string, userText: string): Promise<boolean> {
  const text = userText.trim();
  if (!text) return Promise.resolve(false);
  const key = text.toLowerCase();
  const scope = queryCacheScope();
  const memo = memoKey(key);
  let verdict = verdicts.get(memo);
  if (verdict === undefined) {
    const saved = peekQuery<boolean>(["turn-sources", key]);
    if (saved !== undefined) {
      settled.set(memo, saved);
      verdict = Promise.resolve(saved);
      verdicts.set(memo, verdict);
      return verdict;
    }
    verdict = fetch(`/api/chats/${encodeURIComponent(sessionId)}/turn-sources`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text })
    }).then(async (response) => {
      const payload = await response.json().catch(() => null) as { ok?: boolean; showSources?: boolean } | null;
      if (!response.ok || payload?.ok !== true || typeof payload.showSources !== "boolean") return null;
      return payload.showSources;
    }).catch(() => null).then((allowed) => {
      // An answer that lands after a workspace switch belongs to neither cache.
      if (queryCacheScope() !== scope) return allowed ?? false;
      settled.set(memo, allowed ?? false);
      // A failure stays hidden for this page but is not saved, so a reload asks again.
      if (allowed === null) return false;
      writeQuery(["turn-sources", key], allowed, { persist: true });
      return allowed;
    });
    verdicts.set(memo, verdict);
  }
  return verdict;
}
