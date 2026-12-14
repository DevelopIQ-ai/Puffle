const shutdownTasks: Array<() => Promise<unknown>> = [];
let drainPromise: Promise<void> | undefined;

/** Register async work that must be drained before the process exits. */
export function registerShutdownTask(task: () => Promise<unknown>): void {
  shutdownTasks.push(task);
}

/** Run every registered shutdown task, giving each up to the overall timeout.
 * A positive timeout keeps shutdown predictable; tasks that still need more
 * time should finish their own bounded retry loop inside that window. */
export function drainShutdownTasks(timeoutMs = 60_000): Promise<void> {
  return drainPromise ??= Promise.resolve().then(() => runShutdownTasks(timeoutMs));
}

async function runShutdownTasks(timeoutMs: number): Promise<void> {
  const tasks = shutdownTasks.map(async (task) => {
    if (timeoutMs && timeoutMs > 0) {
      const deadline = Date.now() + timeoutMs;
      return new Promise<void>((resolve, reject) => {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          resolve();
          return;
        }
        const timer = setTimeout(() => reject(new Error("shutdown task timeout")), remaining);
        task()
          .then(() => {
            clearTimeout(timer);
            resolve();
          })
          .catch((error) => {
            clearTimeout(timer);
            reject(error);
          });
      });
    }
    return task().catch(() => {});
  });

  await Promise.allSettled(tasks);
}
