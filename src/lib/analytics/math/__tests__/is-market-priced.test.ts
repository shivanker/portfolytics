import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { countsAsEstimate, isMarketPriced } from "@/lib/analytics/math/estimates";
import { ESTIMATED_PRICE_SOURCES, MARKET_PRICE_SOURCES, PRICE_SOURCES } from "@/lib/analytics/types";

/** Every non-test TypeScript file under `src/`. */
function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "__tests__" ? [] : sourceFiles(full);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

/** The operand compared with the literal "MARKET": the identifier (with any property path) beside the operator. */
const COMPARISON = /([\w.?!\]\)]+)\s*[!=]==?\s*"MARKET"|"MARKET"\s*[!=]==?\s*([\w.?!\[\(]+)/g;
/** A chart point's or aggregate's `PointQuality` is "MARKET" too; those comparisons are not about a price source. */
const QUALITY_OPERAND = /(^|\.)(q|quality)$/i;

describe("isMarketPriced", () => {
  it("counts a fresh close and a live quote as market-priced, and nothing else", () => {
    expect(PRICE_SOURCES.filter(isMarketPriced)).toEqual(["MARKET", "MARKET_LIVE"]);
    expect([...MARKET_PRICE_SOURCES]).toEqual(["MARKET", "MARKET_LIVE"]);
    // A live quote is not an estimate, and the estimated sources are unchanged.
    expect(ESTIMATED_PRICE_SOURCES.some(isMarketPriced)).toBe(false);
    expect(countsAsEstimate("MARKET_LIVE", "2026-12-07", "2026-12-07")).toBe(false);
    expect(countsAsEstimate("MARKET", "2026-12-07", "2026-12-04")).toBe(false);
    expect(countsAsEstimate("UNPRICED", "2026-12-07", null)).toBe(true);
  });

  it('is the only test of a price source against "MARKET" in src/', () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(path.join(process.cwd(), "src"))) {
      const lines = fs.readFileSync(file, "utf8").split("\n");
      lines.forEach((line, index) => {
        for (const match of line.matchAll(COMPARISON)) {
          const operand = match[1] ?? match[2];
          if (!QUALITY_OPERAND.test(operand)) offenders.push(`${path.relative(process.cwd(), file)}:${index + 1}: ${line.trim()}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });
});
