import { describe, expect, it } from "vitest";
import { calendarMonths, calendarYears, InvalidPeriodError, monthEndsAndEnd, resolvePeriod } from "@/lib/analytics/math/periods";

const inception = "2020-08-17";

describe("resolvePeriod", () => {
  it("1M from a 31st clamps through February", () => {
    expect(resolvePeriod("1M", { today: "2026-03-31", inception }).start).toBe("2026-03-01");
    const leap = resolvePeriod("1M", { today: "2024-03-31", inception });
    expect(leap.start).toBe("2024-03-01");
    expect(leap.days).toBe(31);
    expect(leap.openingDate).toBe("2024-02-29");
    expect(resolvePeriod("1M", { today: "2026-11-20", inception }).start).toBe("2026-10-21");
  });

  it("3M and 6M are trailing month windows", () => {
    expect(resolvePeriod("3M", { today: "2026-05-31", inception }).start).toBe("2026-03-01");
    expect(resolvePeriod("6M", { today: "2026-08-31", inception }).start).toBe("2026-03-01");
  });

  it("YTD starts on 1 January", () => {
    const p = resolvePeriod("YTD", { today: "2026-11-20", inception });
    expect(p).toMatchObject({ start: "2026-01-01", end: "2026-11-20", days: 324, annualised: false, clampedToInception: false });
  });

  it("1Y across a leap day has 366 days and is annualised", () => {
    const p = resolvePeriod("1Y", { today: "2024-02-29", inception });
    expect(p).toMatchObject({ start: "2023-03-01", days: 366, annualised: true });
    const q = resolvePeriod("1Y", { today: "2025-02-28", inception });
    expect(q).toMatchObject({ start: "2024-02-29", days: 366 });
    const r = resolvePeriod("1Y", { today: "2026-11-20", inception });
    expect(r).toMatchObject({ start: "2025-11-21", days: 365, annualised: true });
  });

  it("ALL starts at inception; 5Y before inception clamps to it", () => {
    expect(resolvePeriod("ALL", { today: "2026-11-20", inception })).toMatchObject({ start: inception, requestedStart: inception, clampedToInception: false, openingDate: "2020-08-16" });
    expect(resolvePeriod("5Y", { today: "2024-06-30", inception })).toMatchObject({ start: inception, requestedStart: "2019-07-01", clampedToInception: true });
  });

  it("CUSTOM validates its range and clamps to inception", () => {
    expect(resolvePeriod("CUSTOM", { today: "2026-11-20", inception, from: "2020-01-01", to: "2021-03-31" })).toMatchObject({
      start: inception,
      end: "2021-03-31",
      clampedToInception: true,
      requestedStart: "2020-01-01"
    });
    expect(() => resolvePeriod("CUSTOM", { today: "2026-11-20", inception, from: "2025-02-01", to: "2025-01-01" })).toThrow(InvalidPeriodError);
    expect(() => resolvePeriod("CUSTOM", { today: "2026-11-20", inception, from: "2026-01-01", to: "2026-11-21" })).toThrow(InvalidPeriodError);
    expect(() => resolvePeriod("CUSTOM", { today: "2026-11-20", inception })).toThrow(InvalidPeriodError);
  });

  it("a window wholly before inception is the dated empty view", () => {
    expect(resolvePeriod("CUSTOM", { today: "2026-11-20", inception, from: "2019-01-01", to: "2019-12-31" })).toMatchObject({
      start: "2019-01-01",
      end: "2019-12-31",
      beforeInception: true,
      clampedToInception: false
    });
  });
});

describe("calendar slicing", () => {
  it("calendar years mark the inception and current years partial", () => {
    expect(calendarYears(inception, "2023-05-02")).toEqual([
      { year: 2020, start: inception, end: "2020-12-31", partial: true },
      { year: 2021, start: "2021-01-01", end: "2021-12-31", partial: false },
      { year: 2022, start: "2022-01-01", end: "2022-12-31", partial: false },
      { year: 2023, start: "2023-01-01", end: "2023-05-02", partial: true }
    ]);
  });

  it("months end on the last day, including leap Februaries", () => {
    const months = calendarMonths("2024-01-15", "2024-03-31");
    expect(months).toEqual([
      { year: 2024, month: 1, start: "2024-01-15", end: "2024-01-31", partial: true },
      { year: 2024, month: 2, start: "2024-02-01", end: "2024-02-29", partial: false },
      { year: 2024, month: 3, start: "2024-03-01", end: "2024-03-31", partial: false }
    ]);
    expect(calendarMonths("2023-02-01", "2023-02-28")[0]).toMatchObject({ end: "2023-02-28", partial: false });
  });

  it("month ends plus the period end", () => {
    expect(monthEndsAndEnd("2024-01-15", "2024-04-10")).toEqual(["2024-01-31", "2024-02-29", "2024-03-31", "2024-04-10"]);
    expect(monthEndsAndEnd("2024-01-15", "2024-03-31")).toEqual(["2024-01-31", "2024-02-29", "2024-03-31"]);
  });
});
