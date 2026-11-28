import { describe, expect, it } from "vitest";
import { FREE_ATTEMPTS, MAX_DELAY_SECONDS, backoffSeconds } from "@/lib/security/throttle";

describe("backoffSeconds", () => {
  it("allows the free attempts, then doubles from one second", () => {
    for (let n = 1; n < FREE_ATTEMPTS; n++) expect(backoffSeconds(n)).toBe(0);
    expect(backoffSeconds(FREE_ATTEMPTS)).toBe(1);
    expect(backoffSeconds(FREE_ATTEMPTS + 1)).toBe(2);
    expect(backoffSeconds(FREE_ATTEMPTS + 4)).toBe(16);
  });

  it("caps at fifteen minutes, however many failures", () => {
    expect(MAX_DELAY_SECONDS).toBe(900);
    expect(backoffSeconds(FREE_ATTEMPTS + 10)).toBe(900);
    expect(backoffSeconds(10_000)).toBe(900);
    expect(Number.isFinite(backoffSeconds(Number.MAX_SAFE_INTEGER))).toBe(true);
  });
});
