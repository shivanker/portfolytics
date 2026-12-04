import { describe, expect, it } from "vitest";
import { ListingRouteError } from "@/lib/listings/errors";
import { classifyQuery, lookupListings } from "@/lib/listings/lookup";
import type { ListingDeps } from "@/lib/listings/choose";
import type { VaultContext } from "@/lib/vault/context";

/** Any use (a database query, a provider request) fails the test. */
const tripwire = <T extends object>(name: string): T =>
  new Proxy({} as T, {
    get(_target, key) {
      throw new Error(`${name}.${String(key)} was used`);
    }
  });

describe("lookup queries", () => {
  it("reads an ISIN whose check digit agrees, upper-cased, and a ticker as typed", () => {
    expect(classifyQuery(" us0378331005 ")).toEqual({ query: "ISIN", value: "US0378331005" });
    expect(classifyQuery("VUSA.L")).toEqual({ query: "TICKER", value: "VUSA.L" });
    expect(classifyQuery("brk-b")).toEqual({ query: "TICKER", value: "brk-b" });
  });

  it("refuses anything else", () => {
    for (const query of ["", "   ", "US0378331006 x", "a b c", "DROP TABLE", "x".repeat(41), "name@example.test", "<script>", "ABC;DEF"]) {
      expect(classifyQuery(query), query).toBeNull();
    }
  });

  it("answers a query of neither shape with 400 before any database query or provider request", async () => {
    const deps: ListingDeps = { prisma: tripwire<ListingDeps["prisma"]>("prisma"), providers: tripwire<NonNullable<ListingDeps["providers"]>>("providers") };
    const vault = tripwire<VaultContext>("vault");
    for (const query of ["not a ticker!", "x".repeat(41), ""]) {
      const failure = await lookupListings(deps, vault, { instrumentToken: "AAAAAAAAAAAAAAAAAAAAAA", query }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(ListingRouteError);
      expect(failure).toMatchObject({ status: 400, code: "NOT_A_TICKER_OR_ISIN" });
    }
  });
});
