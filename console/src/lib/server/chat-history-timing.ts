type Stage = "session" | "mapping" | "tenant" | "permission" | "lineage" | "history" | "total";
const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

export class ChatHistoryTiming {
  readonly requestId = crypto.randomUUID();
  enabled = false;
  enable(): void { this.enabled = true; }
  readonly stages: Partial<Record<Stage, number>> = {};

  record(stage: Stage, milliseconds: number): void {
    if (Number.isFinite(milliseconds)) this.stages[stage] = (this.stages[stage] ?? 0) + Math.max(0, milliseconds);
  }

  async measure<T>(stage: Stage, work: () => Promise<T>): Promise<T> {
    const started = performance.now();
    try { return await work(); }
    finally { this.record(stage, performance.now() - started); }
  }
}

/** Diagnostic IDs join timing evidence only; route auth still owns all access. */
export async function withChatHistoryTiming(
  request: Request,
  work: (timing: ChatHistoryTiming) => Promise<Response>,
  route = "/api/chats/[sessionId]/messages"
): Promise<Response> {
  const timing = new ChatHistoryTiming();
  const openId = request.headers.get("x-puffle-chat-open-id");
  if (openId && ID.test(openId)) timing.enable();
  const clientId = request.headers.get("x-puffle-history-client-request-id");
  if (clientId && ID.test(clientId)) timing.enable();
  const requestId = timing.requestId;
  const correlation = {
    route, request_id: requestId, chat_open_id: openId && ID.test(openId) ? openId : undefined,
    client_request_id: clientId && ID.test(clientId) ? clientId : undefined
  };
  // Log ingress separately: a killed handler cannot emit its completion log.
  if (timing.enabled) console.info("puffle_chat_history_started", JSON.stringify(correlation));
  const started = performance.now();
  let status: number | undefined;
  try {
    const response = await work(timing);
    status = response.status;
    if (!timing.enabled) return response;
    timing.record("total", performance.now() - started);
    response.headers.set("x-puffle-history-request-id", requestId);
    response.headers.set("server-timing", Object.entries(timing.stages)
      .map(([stage, duration]) => `${stage};dur=${duration.toFixed(1)}`).join(", "));
    return response;
  } finally {
    if (timing.enabled) {
      if (timing.stages.total === undefined) timing.record("total", performance.now() - started);
      // Fixed route and numeric durations only. Never log the URL, cursor,
      // headers, query text, caller identity, response body or error message.
      console.info("puffle_chat_history_timing", JSON.stringify({
        ...correlation,
        http_status: status, timings_ms: timing.stages
      }));
    }
  }
}
