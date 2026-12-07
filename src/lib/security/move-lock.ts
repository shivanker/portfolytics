/**
 * The write freeze of a moved user (docs/simplification/IMPLEMENTATION.md R2).
 *
 * `User.docMigratedAt` is set by the move to the new version, in the mover's own transaction,
 * which first takes the same row lock this module takes. Every writer of a user's private rows
 * reads that row `FOR UPDATE` before it writes (`lockUserForWrite`), so the two can never
 * interleave:
 *
 * - A READ COMMITTED writer that waited for the mover reads the row again once the mover commits,
 *   sees the marker, and is refused.
 * - A SERIALIZABLE writer (`withSerializableRetry`) whose snapshot predates the mover's commit
 *   fails its locking read with a serialization error, retries, and is then refused.
 * - A mover that waits for a writer reads the writer's rows after it commits.
 *
 * The lock is the first statement of a writer's transaction (the recorded exception is
 * `recordTransferDecisions`, a READ COMMITTED transaction that locks before its first write). A
 * repository write handed the root client takes the lock in a transaction of its own
 * (`withUserWriteLock`); one handed a transaction that has not taken it takes it then, so a writer
 * missed here still cannot write for a moved user. Refusals carry no private data: the user id is
 * metadata and the marker's date is the user's own, shown only to them.
 */
import { Prisma, type PrismaClient } from "@prisma/client";

type Db = PrismaClient | Prisma.TransactionClient;

export const USER_MOVED_MESSAGE = "Portfolytics has moved on. Reload to open the new version.";

/** A write refused because the user has moved to the new version: 409 `USER_MOVED`. */
export class UserMoved extends Error {
  readonly status = 409;
  readonly code = "USER_MOVED";
  constructor(readonly movedAt: Date) {
    super(USER_MOVED_MESSAGE);
    this.name = "UserMoved";
  }
}

/** The transactions that hold a user's row lock, by user id. Only transaction clients are kept. */
const held = new WeakMap<object, Set<string>>();

/** The root client opens transactions; a transaction client does not. */
function isRootClient(db: Db): db is PrismaClient {
  return "$transaction" in db;
}

/**
 * Takes the user's row lock in this transaction and refuses a moved user. Run it before the
 * transaction's first statement; a second call in the same transaction costs nothing.
 */
export async function lockUserForWrite(tx: Prisma.TransactionClient, userId: string): Promise<void> {
  if (held.get(tx)?.has(userId)) return;
  const rows = await tx.$queryRaw<Array<{ docMigratedAt: Date | null }>>(Prisma.sql`SELECT "docMigratedAt" FROM "User" WHERE id = ${userId} FOR UPDATE`);
  if (rows.length !== 1) throw Object.assign(new Error("The user was not found"), { status: 401 });
  if (rows[0].docMigratedAt) throw new UserMoved(rows[0].docMigratedAt);
  const users = held.get(tx) ?? new Set<string>();
  users.add(userId);
  held.set(tx, users);
}

/** The bounds of the short transaction a lone repository write runs in. */
export const WRITE_LOCK_TRANSACTION = { maxWait: 5_000, timeout: 15_000 } as const;

/**
 * Runs `write` holding the user's row lock: in a transaction of its own when `db` is the root
 * client, else in the caller's transaction (taking the lock there if it has not been taken).
 */
export async function withUserWriteLock<T>(db: Db, userId: string, write: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  if (isRootClient(db)) {
    return db.$transaction(async (tx) => {
      await lockUserForWrite(tx, userId);
      return write(tx);
    }, WRITE_LOCK_TRANSACTION);
  }
  await lockUserForWrite(db, userId);
  return write(db);
}

/**
 * A route that writes refuses a moved user before any work, from the marker as the session read
 * it (`VaultContext.movedAt`, `SessionUser.movedAt`). Not a lock: the writers above are what
 * freeze a moved user.
 */
export function refuseMovedWrite(signedIn: { movedAt?: Date | null }): void {
  if (signedIn.movedAt) throw new UserMoved(signedIn.movedAt);
}
