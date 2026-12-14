const queues = new Map<string, Promise<unknown>>();

/** Runs work for one key in the order the calls arrived. Parallel tool calls in
 *  one step start in the model's order, so a click, type and Return batch keeps
 *  that order instead of racing for the browser lease. A failed call does not
 *  stop the ones after it. */
export function inCallOrder<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  const run = previous.then(work, work);
  const tail = run.then(() => undefined, () => undefined);
  queues.set(key, tail);
  void tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
  return run;
}
