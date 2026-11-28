import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/env", () => ({ env: { ANALYTICS_DEMO_DATA: true } }));
vi.mock("@/lib/prisma", () => ({ prisma: new Proxy({}, { get: () => { throw new Error("demo mode must not touch the database"); } }) }));

import * as demo from "@/lib/analytics/fixtures/demo";
import { getAnalyticsFilters, getDiversification, getHoldingDetail, getHoldings, getOverview, getPerformance, getTrustSummary, getValuationStatus } from "@/lib/analytics/services";
import { testVault } from "@/lib/vault/testing";

const anyone = testVault("anyone");

describe("ANALYTICS_DEMO_DATA=1 keeps serving the WP0 fixtures (BUILD_NOTES ruling 27)", () => {
  it("serves the fixtures whatever the query, honouring status, dimensions, and holding ids", async () => {
    expect(await getOverview(anyone, { period: "1M" })).toBe(demo.demoOverview);
    expect(await getPerformance(anyone, {})).toBe(demo.demoPerformance);
    expect(await getAnalyticsFilters(anyone)).toBe(demo.demoFilters);
    expect(await getTrustSummary(anyone, ["x"])).toBe(demo.demoTrust);
    expect(await getValuationStatus(anyone)).toBe(demo.demoTrust.valuation);
    expect((await getHoldings(anyone, { status: "CLOSED" })).rows.every((r) => !r.isOpen)).toBe(true);
    const div = await getDiversification(anyone, { dimension: "region" });
    expect(div.dimension).toBe("region");
    expect(div.overTime.dimension).toBe("region");
    expect((await getDiversification(anyone, { dimension: "region", overTimeDimension: "currency" })).overTime.dimension).toBe("currency");
    expect((await getHoldingDetail(anyone, { instrumentId: "demo-ins-nvda" }))?.instrument.id).toBe("demo-ins-nvda");
    expect(await getHoldingDetail(anyone, { instrumentId: "unknown" })).toBeNull();
  });
});
