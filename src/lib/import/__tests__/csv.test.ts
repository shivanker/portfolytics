import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AccountType, TransactionType } from "@prisma/client";
import { parseTransactionsCsv } from "@/lib/import/csv";
import { computeDedupKey, instrumentKey } from "@/lib/ledger/dedup";

const fixture = fs.readFileSync(path.join(process.cwd(), "tests/fixtures/trading212.csv"), "utf8");

describe("Trading 212-style CSV parsing", () => {
  it("normalizes rows into canonical transactions", () => {
    const transactions = parseTransactionsCsv(fixture, {
      institutionSlug: "trading212",
      accountName: "T212 ISA",
      accountType: AccountType.ISA,
      accountCurrency: "GBP",
      durableAccountKey: "t212-isa"
    });

    expect(transactions).toHaveLength(3);
    expect(transactions[0].type).toBe(TransactionType.BUY);
    expect(transactions[0].amount?.toString()).toBe("-900");
    expect(transactions[1].type).toBe(TransactionType.DEPOSIT);
    expect(transactions[1].amount?.toString()).toBe("1000");
    expect(transactions[0].instrument?.isin).toBe("IE00BK5BQT80");
  });

  it("uses provider ids for stable dedupe keys", () => {
    const [first] = parseTransactionsCsv(fixture, {
      institutionSlug: "trading212",
      accountName: "T212 ISA",
      accountCurrency: "GBP",
      durableAccountKey: "t212-isa"
    });

    expect(computeDedupKey(first)).toBe(computeDedupKey({ ...first, amount: "-999" }));
  });

  it("uses an instrument name when no durable identifier is present", () => {
    const [first] = parseTransactionsCsv(fixture, {
      institutionSlug: "trading212",
      accountName: "T212 ISA",
      accountCurrency: "GBP",
      durableAccountKey: "t212-isa"
    });

    expect(
      instrumentKey({
        ...first,
        instrument: { name: "Name-only holding" }
      })
    ).toBe("NAME-ONLY HOLDING");
  });
});
