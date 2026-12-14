type Continuation = {
  from: string;
  to: string;
  confirmed: (from: string) => void;
  replacement?: Continuation;
  uncertain?: boolean;
};

type Chain = {
  pending: Continuation[];
  tail: Promise<void>;
  active: Continuation | null;
};

/** Keeps each chat's session lineage in order, including links that failed and
 * need another attempt before a later rollover can be committed. */
export class ChatContinuationQueue {
  private selectedKey: string | null = null;
  private chains = new Map<string, Chain>();

  constructor(private readonly isRecorded: (from: string, to: string) => Promise<boolean>) {}

  select(key: string): void {
    this.selectedKey = key;
  }

  enqueue(
    key: string,
    from: string,
    to: string,
    commit: (from: string, to: string) => Promise<void>,
    confirmed: (from: string) => void
  ): Promise<void> {
    let chain = this.chains.get(key);
    if (chain === undefined) {
      chain = { pending: [], tail: Promise.resolve(), active: null };
      this.chains.set(key, chain);
    }
    const currentChain = chain;
    const entry = { from, to, confirmed };
    // A new rollover from the same source replaces an uncommitted branch.
    // An active request must first settle. If it succeeds, the new session
    // continues from its target; if it fails, the new branch uses the source.
    const abandoned = currentChain.pending.findIndex((pending) => pending.from === from && pending.to !== to);
    if (abandoned !== -1) {
      const prior = currentChain.pending[abandoned];
      if (prior === currentChain.active || prior.uncertain === true) {
        currentChain.pending.splice(abandoned + 1);
        prior.replacement = entry;
      } else {
        currentChain.pending.splice(abandoned);
      }
    }
    currentChain.pending.push(entry);
    const operation = currentChain.tail.then(async () => {
      if (!currentChain.pending.includes(entry)) return;
      for (;;) {
        const next = currentChain.pending[0];
        if (next === undefined) return;
        if (next.uncertain === true && next.replacement !== undefined) {
          const recorded = await this.isRecorded(next.from, next.to);
          if (!recorded) {
            currentChain.pending.shift();
            if (next === entry) return;
            continue;
          }
          currentChain.pending.shift();
          next.replacement.from = next.to;
          if (this.selectedKey === key) next.confirmed(next.from);
          if (next === entry) return;
          continue;
        }
        currentChain.active = next;
        try {
          await commit(next.from, next.to);
        } catch (cause) {
          next.uncertain = true;
          if (next.replacement === undefined) throw cause;
          const recorded = await this.isRecorded(next.from, next.to);
          if (!recorded) {
            currentChain.pending.shift();
            throw cause;
          }
        } finally {
          currentChain.active = null;
        }
        currentChain.pending.shift();
        if (next.replacement !== undefined) next.replacement.from = next.to;
        if (this.selectedKey === key) next.confirmed(next.from);
        if (next === entry) return;
      }
    });
    const settled = operation.then(() => undefined, () => undefined);
    currentChain.tail = settled;
    void settled.then(() => {
      if (currentChain.tail === settled && currentChain.pending.length === 0) {
        this.chains.delete(key);
      }
    });
    return operation;
  }
}
