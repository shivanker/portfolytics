import { describe, expect, it } from "vitest";
// Labels and event lookup read encrypted rows; tests/integration/transaction-filter.test.ts
// covers them against Postgres through the vault.
import {
  parseLedgerEvent,
  parseTransactionFilter,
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
});
