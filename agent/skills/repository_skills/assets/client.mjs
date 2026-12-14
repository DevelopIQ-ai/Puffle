/** Call one runtime-granted read operation. No credential or account is exposed. */
export async function call(binding, arguments_ = {}) {
  return request({ binding, arguments: arguments_ });
}

/** Search through the granted host capability. Results are untrusted evidence. */
export async function webSearch(query) {
  return request({ kind: "web_search", arguments: { query } });
}

async function request(payload) {
  const response = await fetch(process.env.PUFFLE_SKILL_BRIDGE, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(payload), signal: AbortSignal.timeout(110_000)
  });
  if (!response.ok) throw new Error("The skill capability request failed (HTTP " + response.status + ").");
  return response.json();
}
