import { describe, expect, it } from "vitest";
import {
  addDays,
  addMonths,
  daysBetween,
  eachDay,
  endOfMonth,
  fromDbDate,
  isLocalDate,
  startOfMonth,
  startOfYear,
  toDbDate,
  toLocalDate,
  todayIn
} from "@/lib/analytics/dates";

const LONDON = "Europe/London";

describe("toLocalDate", () => {
  it("keeps a just-after-midnight UTC instant on the same London day in GMT", () => {
    expect(toLocalDate(new Date("2024-03-31T00:30:00Z"), LONDON)).toBe("2024-03-31");
  });

  it("moves a late-evening UTC instant to the next London day in BST", () => {
    expect(toLocalDate(new Date("2024-06-30T23:30:00Z"), LONDON)).toBe("2024-07-01");
  });

  it("handles the BST-to-GMT change night", () => {
    // 2026-10-25 01:00 UTC is when London leaves BST; 00:30Z is 01:30 BST that morning.
    expect(toLocalDate(new Date("2026-10-25T00:30:00Z"), LONDON)).toBe("2026-10-25");
  });

  it("uses the requested zone, not the host's", () => {
    const instant = new Date("2026-01-01T03:00:00Z");
    expect(toLocalDate(instant, "America/New_York")).toBe("2025-12-31");
    expect(toLocalDate(instant, "Asia/Tokyo")).toBe("2026-01-01");
  });

  it("rejects an unknown zone and an invalid instant", () => {
    expect(() => toLocalDate(new Date(), "Not/AZone")).toThrow(RangeError);
    expect(() => toLocalDate(new Date("nope"), LONDON)).toThrow(RangeError);
  });

  it("todayIn reads the injected clock", () => {
    expect(todayIn(LONDON, new Date("2026-11-20T23:59:00Z"))).toBe("2026-11-20");
    expect(todayIn("Asia/Tokyo", new Date("2026-11-20T23:59:00Z"))).toBe("2026-11-21");
  });
});

describe("calendar arithmetic", () => {
  it("addMonths clamps the day of month", () => {
    expect(addMonths("2026-03-31", -1)).toBe("2026-02-28");
    expect(addMonths("2024-03-31", -1)).toBe("2024-02-29");
    expect(addMonths("2024-02-29", 12)).toBe("2025-02-28");
    expect(addMonths("2026-01-31", 1)).toBe("2026-02-28");
    expect(addMonths("2026-11-20", -12)).toBe("2025-11-20");
    expect(addMonths("2026-01-15", -13)).toBe("2024-12-15");
  });

  it("addDays crosses month, year, and leap-day boundaries", () => {
    expect(addDays("2024-02-28", 1)).toBe("2024-02-29");
    expect(addDays("2024-02-29", 1)).toBe("2024-03-01");
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(addDays("2026-03-01", -1)).toBe("2026-02-28");
  });

  it("daysBetween counts whole days across DST changes", () => {
    expect(daysBetween("2026-03-28", "2026-03-30")).toBe(2); // BST starts 2026-03-29
    expect(daysBetween("2026-10-24", "2026-10-26")).toBe(2); // BST ends 2026-10-25
    expect(daysBetween("2023-01-01", "2024-01-01")).toBe(365);
    expect(daysBetween("2024-01-01", "2025-01-01")).toBe(366);
    expect(daysBetween("2026-11-20", "2026-11-19")).toBe(-1);
  });

  it("eachDay is inclusive and empty when reversed", () => {
    expect([...eachDay("2024-02-27", "2024-03-01")]).toEqual(["2024-02-27", "2024-02-28", "2024-02-29", "2024-03-01"]);
    expect([...eachDay("2024-03-01", "2024-03-01")]).toEqual(["2024-03-01"]);
    expect([...eachDay("2024-03-02", "2024-03-01")]).toEqual([]);
  });

  it("month and year boundaries", () => {
    expect(endOfMonth("2024-02-10")).toBe("2024-02-29");
    expect(endOfMonth("2026-12-01")).toBe("2026-12-31");
    expect(startOfMonth("2026-11-20")).toBe("2026-11-01");
    expect(startOfYear("2026-11-20")).toBe("2026-01-01");
  });

  it("validates LocalDate strings", () => {
    expect(isLocalDate("2024-02-29")).toBe(true);
    expect(isLocalDate("2023-02-29")).toBe(false);
    expect(isLocalDate("2026-13-01")).toBe(false);
    expect(isLocalDate("2026-1-01")).toBe(false);
    expect(isLocalDate(20260101)).toBe(false);
    expect(() => addDays("2026-02-30", 1)).toThrow(RangeError);
  });
});

describe("@db.Date conversion", () => {
  it("round-trips through UTC midnight", () => {
    const date = toDbDate("2026-10-25");
    expect(date.toISOString()).toBe("2026-10-25T00:00:00.000Z");
    expect(fromDbDate(date)).toBe("2026-10-25");
    expect(fromDbDate(new Date("2020-08-17T00:00:00.000Z"))).toBe("2020-08-17");
  });
});
