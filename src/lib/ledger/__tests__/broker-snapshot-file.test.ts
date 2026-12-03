import { describe, expect, it } from "vitest";
import { readBrokerSnapshotFile } from "@/lib/ledger/broker-snapshot-file";
import { MAX_MANUAL_SNAPSHOT_BYTES, parseManualSnapshot } from "@/lib/ledger/manual-snapshots";

const NOW = new Date("2026-01-15T12:00:00Z");
const FILE = {
  asOf: "2026-01-15T09:30:00Z",
  note: "read off the broker's holdings page",
  positions: [
    { isin: "GB00AAAAAAA6", quantity: "120.5", marketValue: "1234.56", currency: "GBP" },
    { figi: "BBG000000AB1", quantity: "10", note: "held in the plan's share account" },
    { symbol: "EXMPL", quantity: "3" }
  ],
  cashBalances: [{ currency: "GBP", balance: "10.00" }]
};
const text = (value: unknown) => JSON.stringify(value, null, 2);
const reason = (content: string) => {
  try {
    parseManualSnapshot(content, NOW);
    return null;
  } catch (error) {
    return { message: (error as Error).message, status: (error as { status?: number }).status };
  }
};

describe("readBrokerSnapshotFile", () => {
  it("reads positions named by ISIN, FIGI, or symbol, with notes", () => {
    const { document, summary } = readBrokerSnapshotFile(text(FILE), NOW);
    expect(summary).toEqual({ asOf: new Date("2026-01-15T09:30:00Z"), positions: { isin: 1, figi: 1, symbol: 1 }, cashBalances: 1, notes: 2 });
    expect(document.positions?.map((position) => position.ref)).toEqual([
      { kind: "isin", value: "GB00AAAAAAA6" },
      { kind: "figi", value: "BBG000000AB1" },
      { kind: "symbol", value: "EXMPL" }
    ]);
  });

  it("takes a file with only one of the two lists", () => {
    const { summary } = readBrokerSnapshotFile(text({ asOf: FILE.asOf, cashBalances: FILE.cashBalances }), NOW);
    expect(summary).toMatchObject({ positions: null, cashBalances: 1 });
  });

  it("refuses what the evidence path refuses, naming the field", () => {
    const position = (extra: object) => text({ ...FILE, positions: [{ quantity: "1", ...extra }] });
    expect(reason(position({}))).toEqual({ status: 400, message: "positions.0: Name each position by exactly one of instrumentId, isin, figi, or symbol" });
    expect(reason(position({ isin: "GB00AAAAAAA6", figi: "BBG000000AB1" }))?.message).toMatch(/exactly one of/);
    expect(reason(position({ isin: "GB00AAAAAAA1" }))?.message).toBe("positions.0.isin: ISIN must be 12 characters ending in a check digit that agrees");
    expect(reason(position({ figi: "bbg000000ab1" }))?.message).toMatch(/^positions\.0\.figi: FIGI must be/);
    expect(reason(position({ symbol: "not a ticker!" }))?.message).toMatch(/^positions\.0\.symbol: Symbol must be a ticker/);
    expect(reason(position({ isin: "GB00AAAAAAA6", marketValue: "1" }))?.message).toBe("positions.0.currency: Position currency is required with market value");
    expect(reason(position({ isin: "GB00AAAAAAA6", quantity: "1.0000000000001" }))?.message).toMatch(/exceeds numeric\(36,12\) precision/);
    expect(reason(text({ ...FILE, positions: [FILE.positions[0], FILE.positions[0]] }))?.message).toBe("positions.1.isin: Each instrument can appear only once");
    expect(reason(text({ ...FILE, extra: true }))?.message).toMatch(/extra/);
    expect(reason(text({ asOf: FILE.asOf }))?.message).toBe("At least one snapshot domain is required");
    expect(reason(text({ ...FILE, asOf: "2026-01-15T12:06:00Z" }))?.message).toBe("Snapshot date cannot be more than five minutes in the future");
    expect(reason("{")?.message).toBe("Request body must be valid JSON");
  });

  it("refuses a currency that is not an upper-case ISO code, so pence are never read as pounds", () => {
    const message = "Currency must be an upper-case three-letter ISO code such as GBP (give pence as pounds: 1.25 GBP, not 125 GBp)";
    for (const written of ["GBp", "gbp", "Gbp"]) {
      expect(reason(text({ ...FILE, cashBalances: [{ currency: written, balance: "125" }] }))).toEqual({ status: 400, message: `cashBalances.0.currency: ${message}` });
      expect(reason(text({ ...FILE, positions: [{ ...FILE.positions[0], currency: written }] }))?.message).toBe(`positions.0.currency: ${message}`);
    }
    expect(readBrokerSnapshotFile(text({ ...FILE, cashBalances: [{ currency: " GBP ", balance: "1.25" }] }), NOW).document.cashBalances).toEqual([{ currency: "GBP", balance: "1.25" }]);
  });

  it("applies the evidence path's size limit offline", () => {
    const padded = (size: number) => {
      const base = text(FILE);
      return `${base}${" ".repeat(size - Buffer.byteLength(base, "utf8"))}`;
    };
    expect(readBrokerSnapshotFile(padded(MAX_MANUAL_SNAPSHOT_BYTES), NOW).summary.cashBalances).toBe(1);
    expect(() => readBrokerSnapshotFile(padded(MAX_MANUAL_SNAPSHOT_BYTES + 1), NOW)).toThrow(expect.objectContaining({ status: 413, message: "Manual snapshot body is too large" }));
  });
});
