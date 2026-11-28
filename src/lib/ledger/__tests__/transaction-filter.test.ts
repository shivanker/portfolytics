import { describe, expect, it } from "vitest";
// Labels and event lookup read encrypted rows; tests/integration/transaction-filter.test.ts
// covers them against Postgres through the vault.
import {
  parseLedgerEvent,
  parseTransactionFilter,
  transactionsHref,
  withLedgerEvent
} from "@/lib/ledger/transaction-filter";

describe("transaction filter", () => {
  it("reads optional instrument and account ids, ignoring anything malformed", () => {
    const token = "AbCdEfGhIjKlMnOpQrSt_-";
    expect(parseTransactionFilter({})).toEqual({ instrumentToken: null, accountId: null });
    expect(parseTransactionFilter({ instrument: token, accountId: ["acc-1", "acc-2"] })).toEqual({ instrumentToken: token, accountId: "acc-1" });
    expect(parseTransactionFilter({ instrument: "x' OR 1=1", accountId: "a".repeat(65) })).toEqual({ instrumentToken: null, accountId: null });
    // A catalogue id is not an instrument token, under either name.
    expect(parseTransactionFilter({ instrumentId: "cm3x9k2p40000abcdefghijkl", instrument: "ins_1" })).toEqual({ instrumentToken: null, accountId: null });
  });

  it("builds the holding detail's link, with the selected event when given", () => {
    expect(transactionsHref("tok-1")).toBe("/transactions?instrument=tok-1");
    expect(transactionsHref("tok-1", "acc-1")).toBe("/transactions?instrument=tok-1&accountId=acc-1");
    expect(transactionsHref("tok-1", null, "tx-9")).toBe("/transactions?instrument=tok-1&event=tx-9");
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
