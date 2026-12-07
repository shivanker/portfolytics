import { TransactionSource } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { evidenceCutoff, evidenceKind, statedOffsetMinutes } from "@/lib/ledger/evidence-cutoff";

const NOW = new Date("2026-08-20T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

describe("statedOffsetMinutes", () => {
  it("reads the offset an ISO date-time's text states", () => {
    expect(statedOffsetMinutes("2026-08-03T09:00:00Z")).toBe(0);
    expect(statedOffsetMinutes("2026-08-03T09:00:00.5+01:00")).toBe(60);
    expect(statedOffsetMinutes("2026-08-03T09:00-0530")).toBe(-330);
    expect(statedOffsetMinutes("2026-08-03T09:00:00+05:45")).toBe(345);
    expect(statedOffsetMinutes("2026-08-03T09:00:00+24:00")).toBeNull();
    expect(statedOffsetMinutes("2026-08-03T09:00:00")).toBeNull();
  });
});

describe("evidenceCutoff", () => {
  it("treats a statement's own evidence as precise and a manual set as dated", () => {
    expect(evidenceKind(TransactionSource.CSV)).toBe("precise");
    expect(evidenceKind(TransactionSource.MANUAL)).toBe("dated");
  });

  it("ends precise evidence at its instant and shows the statement's own day", () => {
    const asOf = new Date("2026-08-04T03:59:59.000Z"); // 23:59:59 on 3 August in New York (EDT)
    expect(evidenceCutoff({ source: TransactionSource.CSV, asOf, statedOffset: { offsetMinutes: -240 } }, NOW)).toEqual({ end: asOf.getTime(), through: "2026-08-03" });
    // Without the zone's offset, the day is the one whose last second the as-of time is.
    expect(evidenceCutoff({ source: TransactionSource.CSV, asOf }, NOW)).toEqual({ end: asOf.getTime(), through: "2026-08-03" });
    const tokyo = new Date("2026-08-03T14:59:59.000Z"); // 23:59:59 on 3 August in Tokyo
    expect(evidenceCutoff({ source: TransactionSource.CSV, asOf: tokyo }, NOW)?.through).toBe("2026-08-03");
    expect(evidenceCutoff({ source: TransactionSource.CSV, asOf: tokyo, statedOffset: { offsetMinutes: 540 } }, NOW)?.through).toBe("2026-08-03");
  });

  it("ends dated evidence at the last instant of its stated day in the zone of its offset, inclusive", () => {
    const cutoff = evidenceCutoff({ source: TransactionSource.MANUAL, asOf: new Date("2026-08-04T03:30:00.000Z"), statedOffset: { offsetMinutes: -240 } }, NOW)!;
    expect(cutoff.through).toBe("2026-08-03");
    expect(iso(cutoff.end)).toBe("2026-08-04T03:59:59.999Z");
    // A set stored before the offset was kept is read in UTC, as before.
    const legacy = evidenceCutoff({ source: TransactionSource.MANUAL, asOf: new Date("2026-08-04T03:30:00.000Z") }, NOW)!;
    expect(legacy.through).toBe("2026-08-04");
    expect(iso(legacy.end)).toBe("2026-08-04T23:59:59.999Z");
    const east = evidenceCutoff({ source: TransactionSource.MANUAL, asOf: new Date("2026-08-03T20:00:00.000Z"), statedOffset: { offsetMinutes: 330 } }, NOW)!;
    expect([east.through, iso(east.end)]).toEqual(["2026-08-04", "2026-08-04T18:29:59.999Z"]);
  });

  it("gives evidence dated after today in its own zone, or at no real instant, no usable date", () => {
    const monday = { source: TransactionSource.MANUAL, asOf: new Date("2026-08-04T03:30:00.000Z"), statedOffset: { offsetMinutes: -240 } };
    expect(evidenceCutoff(monday, new Date("2026-08-04T03:45:00.000Z"))?.through).toBe("2026-08-03");
    expect(evidenceCutoff(monday, new Date("2026-08-03T03:00:00.000Z"))).toBeNull();
    expect(evidenceCutoff({ source: TransactionSource.CSV, asOf: new Date(Number.NaN) }, NOW)).toBeNull();
  });
});
