/**
 * The plain Slack web api call, bounded well below the outbound receipt lease
 * window so a hung request cannot outlive the claim that owns the delivery.
 */
export const SLACK_POST_TIMEOUT_MS = 15_000;

export async function slackApi<T>(
  token: string,
  endpoint: string,
  body?: unknown,
  timeoutMs = SLACK_POST_TIMEOUT_MS
): Promise<T> {
  const response = await fetch(`https://slack.com/api/${endpoint}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json; charset=utf-8"
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!response.ok) {
    throw new Error(`slack ${endpoint} returned ${response.status}`);
  }
  return (await response.json()) as T;
}
