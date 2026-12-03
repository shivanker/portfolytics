/**
 * A Prisma client that lets a test change the ledger between a caller's own reading of it and its
 * commit: `beforeNextCommit(change)` runs `change` (on the real client) just before the next
 * serializable transaction opens, which is where the import engine commits. Every other call goes
 * straight to the real client.
 */
import { Prisma, type PrismaClient } from "@prisma/client";

export function racingClient(prisma: PrismaClient) {
  let pending: (() => Promise<void>) | null = null;
  let fired = 0;
  const client = new Proxy(prisma, {
    get(target, property) {
      if (property === "$transaction") {
        return async (operation: unknown, options?: { isolationLevel?: Prisma.TransactionIsolationLevel }) => {
          if (pending && options?.isolationLevel === Prisma.TransactionIsolationLevel.Serializable) {
            const change = pending;
            pending = null;
            fired += 1;
            await change();
          }
          return (target.$transaction as (operation: unknown, options?: unknown) => Promise<unknown>)(operation, options);
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    }
  });
  return {
    client,
    beforeNextCommit(change: () => Promise<void>) {
      pending = change;
    },
    /** How many changes have run. */
    get fired() {
      return fired;
    }
  };
}
