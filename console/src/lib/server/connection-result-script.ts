import { AUTHORIZATION_RESULT_PREFIX, AUTHORIZATION_TTL_MS } from "../connection-authorization";

/** Publish only the verified callback outcome, never the provider code or credentials. */
export function connectionResultScript(channel: "puffle-github-connect" | "puffle-oauth-connect", result: {
  state: string; outcome: "connected" | "failed"; integration?: string; message?: string | null;
}): string {
  const payload = JSON.stringify({ ...result, channel }).replaceAll("<", "\\u003c");
  return `<script>
const result = ${payload};
try {
  const prefix = ${JSON.stringify(AUTHORIZATION_RESULT_PREFIX)};
  const keys = Object.keys(localStorage).filter(key => key.startsWith(prefix));
  for (const key of keys) {
    try { if (JSON.parse(localStorage.getItem(key)).expiresAt <= Date.now()) localStorage.removeItem(key); }
    catch { localStorage.removeItem(key); }
  }
  const remaining = Object.keys(localStorage).filter(key => key.startsWith(prefix));
  for (const key of remaining.slice(0, Math.max(0, remaining.length - 49))) localStorage.removeItem(key);
  localStorage.setItem(prefix + result.state, JSON.stringify({ state: result.state, channel: result.channel,
    outcome: result.outcome, integration: result.integration, expiresAt: Date.now() + ${AUTHORIZATION_TTL_MS} }));
} catch {}
try {
  const channel = new BroadcastChannel(result.channel);
  channel.postMessage(result);
  channel.close();
} catch {}
</script>`;
}
