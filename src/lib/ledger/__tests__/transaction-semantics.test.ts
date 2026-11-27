import { describe, expect, it } from "vitest";
import { TransactionType } from "@prisma/client";
import { affectsCash, affectsQuantity, isExternalFlow } from "@/lib/ledger/transaction-semantics";

describe("transaction semantics", () => {
  it("classifies external flows for future IRR", () => {
    expect(isExternalFlow(TransactionType.DEPOSIT)).toBe(true);
    expect(isExternalFlow(TransactionType.WITHDRAWAL)).toBe(true);
    expect(isExternalFlow(TransactionType.DIVIDEND)).toBe(false);
  });

  it("separates quantity and cash effects", () => {
    expect(affectsQuantity(TransactionType.BUY)).toBe(true);
    expect(affectsCash(TransactionType.BUY)).toBe(true);
    expect(affectsQuantity(TransactionType.DIVIDEND)).toBe(false);
    expect(affectsCash(TransactionType.DIVIDEND)).toBe(true);
  });
});
