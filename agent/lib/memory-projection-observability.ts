export type MemoryProjectionEvent =
  | "attempted"
  | "written"
  | "retryable_failed"
  | "terminal_failed"
  | "repaired";

export function logMemoryProjectionEvent(
  event: MemoryProjectionEvent,
  detail: { orgId: string; count?: number },
  log: (value: string) => void = console.log
): void {
  log(`memory-projection: event=${event} tenant=${detail.orgId} count=${detail.count ?? 1}`);
}
