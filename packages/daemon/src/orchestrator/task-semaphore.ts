export interface SemaphoreLimits {
  maxGlobal: number;
  maxPerAccount: number;
}

interface Waiter {
  accountId: string;
  limits: SemaphoreLimits;
  resolve: (release: () => void) => void;
}

export class TaskSemaphore {
  private activeGlobal = 0;
  private activeByAccount = new Map<string, number>();
  private queue: Waiter[] = [];

  private canAcquire(accountId: string, limits: SemaphoreLimits): boolean {
    const acctActive = this.activeByAccount.get(accountId) ?? 0;
    return this.activeGlobal < limits.maxGlobal && acctActive < limits.maxPerAccount;
  }

  private grant(accountId: string): () => void {
    this.activeGlobal += 1;
    this.activeByAccount.set(accountId, (this.activeByAccount.get(accountId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeGlobal = Math.max(0, this.activeGlobal - 1);
      const next = (this.activeByAccount.get(accountId) ?? 1) - 1;
      if (next <= 0) this.activeByAccount.delete(accountId);
      else this.activeByAccount.set(accountId, next);
      this.drain();
    };
  }

  private drain(): void {
    for (let i = 0; i < this.queue.length; ) {
      const waiter = this.queue[i];
      if (this.canAcquire(waiter.accountId, waiter.limits)) {
        this.queue.splice(i, 1);
        waiter.resolve(this.grant(waiter.accountId));
      } else {
        i += 1;
      }
    }
  }

  acquire(accountId: string, limits: SemaphoreLimits): Promise<() => void> {
    const safeLimits: SemaphoreLimits = {
      maxGlobal: Math.max(1, Math.trunc(limits.maxGlobal)),
      maxPerAccount: Math.max(1, Math.trunc(limits.maxPerAccount)),
    };
    if (this.canAcquire(accountId, safeLimits)) {
      return Promise.resolve(this.grant(accountId));
    }
    return new Promise((resolve) => {
      this.queue.push({ accountId, limits: safeLimits, resolve });
    });
  }

  getActiveCounts(): { global: number; queued: number } {
    return { global: this.activeGlobal, queued: this.queue.length };
  }

  getActiveByAccount(): ReadonlyMap<string, number> {
    return this.activeByAccount;
  }
}
