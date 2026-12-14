import { AsyncLocalStorage } from "node:async_hooks";
import type { TenantExecutor } from "@puffle/executor";

// Only a bounded read batch installs this scope. Never retain an executor across
// turns, callers or approval waits. Failed opens are shared only for this batch.
const batches = new AsyncLocalStorage<Map<string, Promise<TenantExecutor | null>>>();

export async function withExecutorOperationBatch<T>(work: () => Promise<T>): Promise<T> {
  const entries = new Map<string, Promise<TenantExecutor | null>>();
  return batches.run(entries, async () => {
    try { return await work(); }
    finally {
      await Promise.allSettled([...entries.values()].map(async pending => {
        const tenant = await pending;
        await tenant?.close();
      }));
    }
  });
}

/** True inside a read batch, where one tool call runs several operations. */
export function inExecutorOperationBatch(): boolean {
  return batches.getStore() !== undefined;
}

export async function operationExecutorLease(
  key: string,
  share: boolean,
  open: () => Promise<TenantExecutor | null>
): Promise<{ tenant: TenantExecutor | null; shared: boolean }> {
  const entries = share ? batches.getStore() : undefined;
  if (!entries) return { tenant: await open(), shared: false };
  let pending = entries.get(key);
  if (!pending) {
    pending = open();
    entries.set(key, pending);
  }
  return { tenant: await pending, shared: true };
}
