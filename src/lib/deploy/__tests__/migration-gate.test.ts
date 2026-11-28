/**
 * The build's migration gate: a build migrates only a database it can identify, and a preview
 * build never migrates or deploys against production. All hosts and credentials are synthetic.
 */
import { describe, expect, it } from "vitest";
import { databaseHost, decideMigration, isPooledHost, redactConnectionDetails, type GateEnv } from "@/lib/deploy/migration-gate";

const PROD_DIRECT = "postgresql://owner:prod-secret-pw@ep-prod-123456.eu-test-1.aws.example.invalid/app?sslmode=require";
const PROD_POOLED = "postgresql://owner:prod-secret-pw@ep-prod-123456-pooler.eu-test-1.aws.example.invalid/app?sslmode=require";
const BRANCH_DIRECT = "postgresql://owner:branch-secret@ep-branch-654321.eu-test-1.aws.example.invalid/app?sslmode=require";
const BRANCH_POOLED = "postgresql://owner:branch-secret@ep-branch-654321-pooler.eu-test-1.aws.example.invalid/app?sslmode=require";
const PROD_HOST = "ep-prod-123456.eu-test-1.aws.example.invalid";

const production = (extra: GateEnv = {}): GateEnv => ({ VERCEL: "1", VERCEL_ENV: "production", PRODUCTION_DATABASE_HOST: PROD_HOST, DATABASE_URL: PROD_POOLED, DIRECT_DATABASE_URL: PROD_DIRECT, ...extra });
const preview = (extra: GateEnv = {}): GateEnv => ({ VERCEL: "1", VERCEL_ENV: "preview", PRODUCTION_DATABASE_HOST: PROD_HOST, ...extra });

describe("hosts", () => {
  it("compares pooled and direct forms of one database as the same host", () => {
    expect(databaseHost(PROD_POOLED)).toBe(PROD_HOST);
    expect(databaseHost(PROD_DIRECT)).toBe(PROD_HOST);
    expect(databaseHost("mysql://x@y/z")).toBeNull();
    expect(databaseHost("not a url")).toBeNull();
    expect(isPooledHost(PROD_POOLED)).toBe(true);
    expect(isPooledHost(PROD_DIRECT)).toBe(false);
  });
});

describe("decideMigration", () => {
  it("does nothing outside Vercel", () => {
    expect(decideMigration({ DATABASE_URL: PROD_POOLED, DIRECT_DATABASE_URL: PROD_DIRECT })).toMatchObject({ action: "skip" });
  });

  it("migrates production over the direct connection, from DIRECT_DATABASE_URL or the Neon integration's DATABASE_URL_UNPOOLED", () => {
    expect(decideMigration(production())).toMatchObject({ action: "migrate", targetVariable: "DIRECT_DATABASE_URL" });
    expect(decideMigration(production({ DIRECT_DATABASE_URL: undefined, DATABASE_URL_UNPOOLED: PROD_DIRECT }))).toMatchObject({ action: "migrate", targetVariable: "DATABASE_URL_UNPOOLED" });
    expect(decideMigration(production({ PRODUCTION_DATABASE_HOST: "EP-PROD-123456-pooler.eu-test-1.aws.example.invalid." }))).toMatchObject({ action: "migrate" });
  });

  it("refuses a production build it cannot make safe", () => {
    expect(decideMigration(production({ DIRECT_DATABASE_URL: undefined }))).toMatchObject({ action: "refuse" });
    expect(decideMigration(production({ PRODUCTION_DATABASE_HOST: undefined }))).toMatchObject({ action: "refuse" });
    expect(decideMigration(production({ DIRECT_DATABASE_URL: PROD_POOLED }))).toMatchObject({ action: "refuse", reason: expect.stringMatching(/pooled/) });
    expect(decideMigration(production({ DIRECT_DATABASE_URL: BRANCH_DIRECT }))).toMatchObject({ action: "refuse" });
    expect(decideMigration(production({ DATABASE_URL: BRANCH_POOLED }))).toMatchObject({ action: "refuse" });
    expect(decideMigration(production({ DIRECT_DATABASE_URL: "not a url" }))).toMatchObject({ action: "refuse" });
  });

  it("migrates a preview's own database (a Neon preview branch)", () => {
    expect(decideMigration(preview({ DATABASE_URL: BRANCH_POOLED, DATABASE_URL_UNPOOLED: BRANCH_DIRECT }))).toMatchObject({ action: "migrate", targetVariable: "DATABASE_URL_UNPOOLED" });
    expect(decideMigration(preview({ VERCEL_ENV: "development", DATABASE_URL: BRANCH_POOLED, DIRECT_DATABASE_URL: BRANCH_DIRECT }))).toMatchObject({ action: "migrate" });
  });

  it("skips a preview with no database at all", () => {
    expect(decideMigration(preview())).toMatchObject({ action: "skip" });
    expect(decideMigration(preview({ PRODUCTION_DATABASE_HOST: undefined }))).toMatchObject({ action: "skip" });
  });

  it("refuses every preview that would reach the production database, in any variable or form", () => {
    for (const env of [
      preview({ DATABASE_URL: PROD_POOLED, DATABASE_URL_UNPOOLED: PROD_DIRECT }),
      preview({ DATABASE_URL: PROD_POOLED }),
      preview({ DATABASE_URL: BRANCH_POOLED, DATABASE_URL_UNPOOLED: BRANCH_DIRECT, DIRECT_DATABASE_URL: PROD_DIRECT }),
      preview({ DATABASE_URL: PROD_POOLED, DATABASE_URL_UNPOOLED: BRANCH_DIRECT }),
      preview({ VERCEL_ENV: undefined, DATABASE_URL: PROD_POOLED, DIRECT_DATABASE_URL: PROD_DIRECT })
    ]) {
      expect(decideMigration(env)).toMatchObject({ action: "refuse" });
    }
  });

  it("refuses a preview that cannot tell its database from production, or would read a database it did not migrate", () => {
    expect(decideMigration(preview({ PRODUCTION_DATABASE_HOST: undefined, DATABASE_URL: BRANCH_POOLED, DATABASE_URL_UNPOOLED: BRANCH_DIRECT }))).toMatchObject({ action: "refuse" });
    expect(decideMigration(preview({ DATABASE_URL: BRANCH_POOLED }))).toMatchObject({ action: "refuse" });
    expect(decideMigration(preview({ DATABASE_URL_UNPOOLED: BRANCH_POOLED }))).toMatchObject({ action: "refuse", reason: expect.stringMatching(/pooled/) });
    expect(decideMigration(preview({ DATABASE_URL: "postgresql://o:p@ep-other-1-pooler.eu-test-1.aws.example.invalid/app", DATABASE_URL_UNPOOLED: BRANCH_DIRECT }))).toMatchObject({ action: "refuse" });
  });

  it("never puts a connection string, credential, or host in its reasons", () => {
    const envs = [production(), production({ DIRECT_DATABASE_URL: BRANCH_DIRECT }), preview({ DATABASE_URL: PROD_POOLED, DATABASE_URL_UNPOOLED: PROD_DIRECT }), preview({ DATABASE_URL: BRANCH_POOLED, DATABASE_URL_UNPOOLED: BRANCH_DIRECT })];
    for (const env of envs) {
      const { reason } = decideMigration(env);
      for (const secret of ["prod-secret-pw", "branch-secret", "ep-prod", "ep-branch", "example.invalid", "owner"]) expect(reason).not.toContain(secret);
    }
  });
});

describe("redactConnectionDetails", () => {
  it("removes connection strings, both host forms, users, and passwords from a tool's output", () => {
    const output = [
      `Datasource "db": PostgreSQL database "app", schema "public" at "${PROD_HOST}"`,
      `Error: P1001: Can't reach database server at \`ep-prod-123456-pooler.eu-test-1.aws.example.invalid\`:5432`,
      `connecting with ${PROD_DIRECT}`,
      "auth failed for user owner with password prod-secret-pw"
    ].join("\n");
    const redacted = redactConnectionDetails(output, [PROD_DIRECT]);
    for (const secret of ["prod-secret-pw", "ep-prod-123456", "example.invalid", "postgresql://"]) expect(redacted).not.toContain(secret);
    expect(redacted).toContain("PostgreSQL database");
  });
});
