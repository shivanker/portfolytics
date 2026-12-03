import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { combineAccountSeries, type AccountDaily } from "@/lib/analytics/services/load";
import { D, Decimal } from "@/lib/decimal";

/**
 * Decrypted figures never sit in module-level state (docs/PRIVACY_MODEL.md "Rules for code" 2):
 * the analytics services memoise on the request's context and on the rows it loaded, never in
 * a module-level map.
 */
describe("analytics services keep no module-level cache", () => {
  const dir = path.join(process.cwd(), "src/lib/analytics/services");
  const files = fs.readdirSync(dir).filter((name) => name.endsWith(".ts"));

  it("declares no module-level Map, WeakMap, or counter in any service module", () => {
    const offenders = files.flatMap((name) =>
      [...fs.readFileSync(path.join(dir, name), "utf8").matchAll(/^(?:export\s+)?(?:const|let|var)\s+(\w+)\s*(?::[^=]+)?=\s*new\s+(?:Weak)?Map\b|^let\s+(\w+)\s*(?::[^=]+)?=\s*\d/gm)].map(
        (match) => `${name}: ${match[1] ?? match[2]}`
      )
    );
    expect(offenders).toEqual([]);
  });

  it("caches a combination on the loaded rows, so each request's rows have their own", () => {
    const rows = (): AccountDaily => ({
      accountId: "a",
      dates: ["2025-01-01"],
      total: [D(100)],
      cash: [D(100)],
      flow: [D(100)],
      unpriced: [0],
      flagEstimated: [new Decimal(0)],
      byDate: new Map([["2025-01-01", 0]])
    });
    const first = rows();
    const other = { ...rows(), accountId: "b" };
    expect(combineAccountSeries([first])).toBe(combineAccountSeries([first]));
    expect(combineAccountSeries([first, other])).toBe(combineAccountSeries([first, other]));
    expect(combineAccountSeries([first, other])).not.toBe(combineAccountSeries([first]));
    // Another request loads its own rows and gets its own series.
    expect(combineAccountSeries([rows()])).not.toBe(combineAccountSeries([first]));
    expect(first.combined?.series).toBe(combineAccountSeries([first]));
  });
});
