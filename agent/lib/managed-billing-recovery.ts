const RETRY_DELAYS_MS = [500, 1_000, 2_000];
const pending = new Map<string, Set<Promise<unknown>>>();
const key = (orgId: string, sessionId: string) => JSON.stringify([orgId, sessionId]);

function transient(cause: unknown): boolean {
  if (typeof cause !== "object" || cause === null) return false;
  const code = "code" in cause ? cause.code : undefined;
  if (typeof code === "string" && /^(08[0-9A-Z]{3}|40001|40P01|55P03|57014|57P0[123]|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN)$/.test(code)) return true;
  return cause instanceof Error && /^(Query read timeout|timeout exceeded when trying to connect|Connection terminated(?: unexpectedly| due to connection timeout)?|Client has encountered a connection error and is not queryable|Client was closed and is not queryable)$/i.test(cause.message);
}

/** Retry only the idempotent final ledger write, never model execution. */
export async function retryManagedBillingWrite<T>(work: () => Promise<T>, delaysMs: readonly number[] = RETRY_DELAYS_MS): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await work(); }
    catch (cause) {
      const delay = delaysMs[attempt];
      if (delay === undefined || !transient(cause)) throw cause;
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}

/** Keep a session's background write alive until recovery finishes. */
export function retainManagedBillingWrite(orgId: string, sessionId: string | undefined, work: Promise<unknown>): void {
  if (sessionId === undefined) return;
  const id = key(orgId, sessionId);
  const writes = pending.get(id) ?? new Set<Promise<unknown>>();
  pending.set(id, writes);
  writes.add(work);
  const finished = () => {
    writes.delete(work);
    if (writes.size === 0) pending.delete(id);
  };
  void work.then(finished, finished);
}

/** Eve awaits this after recording the session's terminal event. */
export async function settleManagedBilling(orgId: string, sessionId: string): Promise<void> {
  const id = key(orgId, sessionId);
  while (pending.has(id)) await Promise.allSettled(pending.get(id)!);
}
