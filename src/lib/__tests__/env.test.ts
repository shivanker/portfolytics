/**
 * A production server refuses to start with a missing, default, or placeholder secret, without
 * its database or URL, with demo data on, or as a preview pointed at the production database.
 * Every value here is synthetic.
 */
import { describe, expect, it } from "vitest";
import { assertProductionEnvironment, DEVELOPMENT_AUTH_SECRET, mustCheckProductionEnvironment, productionEnvironmentProblems, type EnvSource } from "@/lib/env";

const GOOD: EnvSource = {
  NODE_ENV: "production",
  AUTH_SECRET: "synthetic-auth-secret-0123456789-abcdefghij",
  CRON_SECRET: "synthetic-cron-secret-0123",
  DATABASE_URL: "postgresql://u:synthetic-pw@ep-prod-1-pooler.eu-test-1.aws.example.invalid/app?sslmode=require",
  APP_URL: "https://portfolytics.example.test"
};

describe("productionEnvironmentProblems", () => {
  it("accepts a complete production environment", () => {
    expect(productionEnvironmentProblems(GOOD)).toEqual([]);
    expect(productionEnvironmentProblems({ ...GOOD, APP_URL: "http://127.0.0.1:3150" })).toEqual([]); // a local `next start`
  });

  it.each([
    ["AUTH_SECRET", undefined],
    ["AUTH_SECRET", ""],
    ["AUTH_SECRET", DEVELOPMENT_AUTH_SECRET],
    ["AUTH_SECRET", "replace-with-at-least-32-random-bytes"],
    ["AUTH_SECRET", "tiny-x2"],
    ["CRON_SECRET", undefined],
    ["CRON_SECRET", "replace-with-a-long-random-string"],
    ["CRON_SECRET", "tiny-x1"],
    ["CRON_SECRET", GOOD.AUTH_SECRET],
    ["DATABASE_URL", undefined],
    ["DATABASE_URL", "not a connection string"],
    ["APP_URL", undefined],
    ["APP_URL", "http://portfolytics.example.test"],
    ["APP_URL", "not a url"]
  ])("refuses %s = %j, naming the variable and never the value", (name, value) => {
    const problems = productionEnvironmentProblems({ ...GOOD, [name]: value });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(name);
    if (value && value.length > 3) expect(problems.join(" ")).not.toContain(value);
  });

  it("refuses demo data in production", () => {
    expect(productionEnvironmentProblems({ ...GOOD, ANALYTICS_DEMO_DATA: "1" })).toEqual([expect.stringContaining("ANALYTICS_DEMO_DATA")]);
  });

  it("refuses a preview deployment whose database is the production database, in either host form", () => {
    const preview = { ...GOOD, VERCEL_ENV: "preview", PRODUCTION_DATABASE_HOST: "ep-prod-1.eu-test-1.aws.example.invalid" };
    expect(productionEnvironmentProblems(preview)).toEqual([expect.stringContaining("production database")]);
    expect(productionEnvironmentProblems({ ...preview, PRODUCTION_DATABASE_HOST: "EP-PROD-1-pooler.eu-test-1.aws.example.invalid" })).toHaveLength(1);
    expect(productionEnvironmentProblems({ ...preview, DATABASE_URL: "postgresql://u:p@ep-branch-2-pooler.eu-test-1.aws.example.invalid/app" })).toEqual([]);
    expect(productionEnvironmentProblems({ ...preview, VERCEL_ENV: "production" })).toEqual([]);
  });
});

describe("assertProductionEnvironment", () => {
  it("applies to a production server, not to development, tests, or `next build`", () => {
    expect(mustCheckProductionEnvironment({ NODE_ENV: "production" })).toBe(true);
    expect(mustCheckProductionEnvironment({ NODE_ENV: "production", NEXT_PHASE: "phase-production-build" })).toBe(false);
    expect(mustCheckProductionEnvironment({ NODE_ENV: "development" })).toBe(false);
    expect(mustCheckProductionEnvironment({ NODE_ENV: "test" })).toBe(false);
  });

  it("throws with every problem named, and no value", () => {
    const source = { NODE_ENV: "production", AUTH_SECRET: DEVELOPMENT_AUTH_SECRET, DATABASE_URL: GOOD.DATABASE_URL };
    expect(() => assertProductionEnvironment(source)).toThrow(/AUTH_SECRET.*CRON_SECRET.*APP_URL/);
    try {
      assertProductionEnvironment(source);
    } catch (error) {
      expect(String(error)).not.toContain("synthetic-pw");
      expect(String(error)).not.toContain(DEVELOPMENT_AUTH_SECRET);
    }
    expect(() => assertProductionEnvironment({ ...source, NODE_ENV: "development" })).not.toThrow();
    expect(() => assertProductionEnvironment(GOOD)).not.toThrow();
  });
});
