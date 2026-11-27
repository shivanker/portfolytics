import { describe, expect, it } from "vitest";
import { addDays, eachDay } from "@/lib/analytics/dates";
import { sampleDates } from "@/lib/analytics/math/downsample";

describe("sampleDates", () => {
  it("keeps every day up to 1,000 days", () => {
    const dates = [...eachDay("2024-01-01", addDays("2024-01-01", 999))];
    expect(sampleDates(dates)).toEqual({ sampling: "DAILY", dates });
  });

  it("samples weekly from the end, keeping flow days, the first day, and the end", () => {
    const dates = [...eachDay("2020-01-01", "2023-12-31")];
    const { sampling, dates: out } = sampleDates(dates, ["2021-05-05"]);
    expect(sampling).toBe("WEEKLY");
    expect(out[0]).toBe("2020-01-01");
    expect(out[out.length - 1]).toBe("2023-12-31");
    expect(out).toContain("2021-05-05");
    expect(out).toContain("2023-12-24");
    expect(out.length).toBeLessThan(220);
  });
});
