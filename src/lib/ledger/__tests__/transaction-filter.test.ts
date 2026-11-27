import { describe, expect, it, vi } from "vitest";
import {
  loadTransactionsView,
  parseLedgerEvent,
  parseTransactionFilter,
  resolveTransactionFilter,
  TRANSACTIONS_PAGE_LIMIT,
  transactionsHref,
  transactionWhere,
  withLedgerEvent
} from "@/lib/ledger/transaction-filter";

describe("transaction filter", () => {
  it("reads optional instrument and account ids, ignoring anything malformed", () => {
    expect(parseTransactionFilter({})).toEqual({ instrumentId: null, accountId: null });
    expect(parseTransactionFilter({ instrumentId: "ins_1", accountId: ["acc-1", "acc-2"] })).toEqual({ instrumentId: "ins_1", accountId: "acc-1" });
    expect(parseTransactionFilter({ instrumentId: "x' OR 1=1", accountId: "a".repeat(65) })).toEqual({ instrumentId: null, accountId: null });
  });

  it("always scopes the query to the signed-in user", () => {
    expect(transactionWhere("user-1", { instrumentId: null, accountId: null })).toEqual({ userId: "user-1" });
    expect(transactionWhere("user-1", { instrumentId: "ins-1", accountId: "acc-1" })).toEqual({ userId: "user-1", instrumentId: "ins-1", accountId: "acc-1" });
  });

  it("names the instrument and account only from the user's own data", async () => {
    const prisma = {
      transaction: { findFirst: vi.fn(async ({ where }: { where: { userId: string } }) => (where.userId === "user-1" ? { instrument: { name: "Example Corp", symbol: "EXC" } } : null)) },
      account: { findFirst: vi.fn(async ({ where }: { where: { userId: string } }) => (where.userId === "user-1" ? { name: "Example ISA" } : null)) }
    };
    const own = await resolveTransactionFilter(prisma as never, "user-1", { instrumentId: "ins-1", accountId: "acc-1" });
    expect(own).toEqual({ active: true, instrument: { id: "ins-1", label: "Example Corp (EXC)" }, account: { id: "acc-1", label: "Example ISA" } });
    expect(prisma.transaction.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { userId: "user-1", instrumentId: "ins-1" } }));
    expect(prisma.account.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "acc-1", userId: "user-1" } }));
    const foreign = await resolveTransactionFilter(prisma as never, "user-2", { instrumentId: "ins-1", accountId: "acc-1" });
    expect(foreign.instrument?.label).not.toContain("Example");
    expect(foreign.account?.label).not.toContain("Example");
    expect(await resolveTransactionFilter(prisma as never, "user-1", { instrumentId: null, accountId: null })).toEqual({ active: false, instrument: null, account: null });
  });

  it("builds the holding detail's link, with the selected event when given", () => {
    expect(transactionsHref("ins-1")).toBe("/transactions?instrumentId=ins-1");
    expect(transactionsHref("ins-1", "acc-1")).toBe("/transactions?instrumentId=ins-1&accountId=acc-1");
    expect(transactionsHref("ins-1", null, "tx-9")).toBe("/transactions?instrumentId=ins-1&event=tx-9");
    expect(withLedgerEvent("/transactions?instrumentId=ins-1&accountId=acc-1", "tx-9")).toBe("/transactions?instrumentId=ins-1&accountId=acc-1&event=tx-9");
    expect(withLedgerEvent("/transactions?event=old", "tx-9")).toBe("/transactions?event=tx-9");
  });

  it("reads one well-formed event id", () => {
    expect(parseLedgerEvent({ event: "tx_1" })).toBe("tx_1");
    expect(parseLedgerEvent({ event: ["tx-1", "tx-2"] })).toBe("tx-1");
    expect(parseLedgerEvent({ event: "tx'; drop" })).toBeNull();
    expect(parseLedgerEvent({})).toBeNull();
  });

  it("finds a selected event older than the newest rows listed, under the signed-in user only", async () => {
    // 500 newer rows are listed; the selected event is older than all of them.
    const listed = Array.from({ length: TRANSACTIONS_PAGE_LIMIT }, (_, i) => ({ id: `new-${i}` }));
    const old = { id: "old-1", tradeDate: new Date("2019-01-02T00:00:00Z") };
    const prisma = {
      transaction: {
        findMany: vi.fn(async () => listed),
        findFirst: vi.fn(async ({ where }: { where: { id?: string; userId: string } }) => (where.id === "old-1" && where.userId === "user-1" ? old : null))
      },
      account: { findFirst: vi.fn(async () => null) }
    };
    const view = await loadTransactionsView(prisma as never, "user-1", { instrumentId: null, accountId: null }, "old-1");
    expect(view.event).toBe(old);
    expect(view.eventListed).toBe(false);
    expect(view.eventMissing).toBe(false);
    expect(prisma.transaction.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "old-1", userId: "user-1" } }));
    const foreign = await loadTransactionsView(prisma as never, "user-2", { instrumentId: null, accountId: null }, "old-1");
    expect(foreign.event).toBeNull();
    expect(foreign.eventMissing).toBe(true);
    const listedEvent = await loadTransactionsView({ ...prisma, transaction: { ...prisma.transaction, findFirst: vi.fn(async () => listed[3]) } } as never, "user-1", { instrumentId: null, accountId: null }, "new-3");
    expect(listedEvent.eventListed).toBe(true);
  });
});
