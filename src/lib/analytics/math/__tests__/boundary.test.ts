import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { chartLevel, chartMoney, exactString, moneyString, statRatio, toStatFloat } from "@/lib/analytics/math/boundary";
import { D } from "@/lib/decimal";

const root = path.resolve(__dirname, "../../../../..");

function sourceFiles(dir: string): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return []; // src/lib/valuation lands with WP2
  }
  return entries.flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(name) ? [full] : [];
  });
}

describe("Decimal-to-float boundary", () => {
  it("no Decimal toNumber calls outside math/boundary.ts under src/lib/analytics or src/lib/valuation", () => {
    const needle = new RegExp("\\.to" + "Number\\(");
    const offenders = ["src/lib/analytics", "src/lib/valuation"]
      .flatMap((dir) => sourceFiles(path.join(root, dir)))
      .filter((file) => !file.endsWith(path.join("math", "boundary.ts")))
      .filter((file) => needle.test(readFileSync(file, "utf8")))
      .map((file) => path.relative(root, file));
    expect(offenders).toEqual([]);
  });

  it("no ad-hoc Number()/parseFloat() of decimals in the analytics services, maths, classification, or demo fixtures", () => {
    const pattern = /(?:Number|parseFloat)\([^)]*\.(?:toFixed|toString|toDecimalPlaces)\(/;
    const offenders = ["math", "services", "classification", "fixtures"]
      .flatMap((dir) => sourceFiles(path.join(root, "src/lib/analytics", dir)))
      .filter((file) => !file.includes(`${path.sep}__tests__${path.sep}`))
      .filter((file) => pattern.test(readFileSync(file, "utf8")))
      .map((file) => path.relative(root, file));
    expect(offenders).toEqual([]);
  });

  it("converts and formats at the documented precision", () => {
    expect(toStatFloat(D("0.125"))).toBe(0.125);
    expect(statRatio(D(1), D(0))).toBeNull();
    expect(statRatio(D(1), D(4))).toBe(0.25);
    expect(chartMoney(D("1234.5678"))).toBe(1234.57);
    expect(chartMoney(D("-0.001"))).toBe(0);
    expect(chartLevel(1.23456789)).toBe(1.234568);
    expect(chartLevel(Number.NaN)).toBeNull();
    expect(moneyString(D("-0.004"))).toBe("0.00");
    expect(moneyString(D("12.345"))).toBe("12.35");
    expect(exactString(D("0.00000001"))).toBe("0.00000001");
    expect(exactString(D("54.859883260000"))).toBe("54.85988326");
  });
});
