/** A scope cannot release its durable lease while a public operation is still running. */
export const admissionLifecycle = () => {
  let closing = false;
  let closed: Promise<void> | undefined;
  const pending = new Set<Promise<unknown>>();
  let operationFailed = false;
  const run = <A>(work: () => Promise<A>): Promise<A> => {
    if (closing) return Promise.reject(new Error("executor is closing"));
    const operation = Promise.resolve().then(work);
    pending.add(operation);
    void operation.then(() => pending.delete(operation), () => { operationFailed = true; pending.delete(operation); });
    return operation;
  };
  return {
    run,
    assertHealthy(): void {
      if (closing || operationFailed) throw new Error("executor migration trial is closed or failed");
    },
    close(drain: () => Promise<void>, release: () => Promise<void>, retainUncertain?: () => Promise<void>): Promise<void> {
      if (closed) return closed;
      closing = true;
      closed = (async () => {
        await Promise.allSettled(pending);
        try { await drain(); } catch (error) {
          // Close the admission connection without deleting a privileged lease.
          if (retainUncertain) await retainUncertain();
          throw error;
        }
        // Failed shutdown retains the durable lease. There is no expiry-based escape.
        if (retainUncertain && operationFailed) await retainUncertain();
        else await release();
      })();
      return closed;
    },
  };
};

/** The SDK Promise facade is a nested plain object; retain symbols and method receivers. */
export const admittedPromiseFacade = <A extends object>(facade: A, lifecycle: ReturnType<typeof admissionLifecycle>): A => {
  const cache = new WeakMap<object, object>();
  const wrap = (target: object): object => {
    const existing = cache.get(target);
    if (existing) return existing;
    const proxy = new Proxy(target, {
      get(object, key) {
        const value: unknown = Reflect.get(object, key, object);
        if (typeof value === "function")
          return (...args: unknown[]) => lifecycle.run(() => Promise.resolve(Reflect.apply(value, object, args)));
        if (value !== null && typeof value === "object") return wrap(value);
        return value;
      },
    });
    cache.set(target, proxy);
    return proxy;
  };
  return wrap(facade) as A;
};
