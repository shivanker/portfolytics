/**
 * Runs once, before any test file: makes this run's template database and migrates it from
 * nothing (`prisma migrate deploy`), so every run also checks that the migrations apply to
 * an empty database. Each test file then gets its own copy of the template (`file.ts`).
 *
 * A run's databases carry its id (`portfolytics_test_r<run>_…`). The run creates them, never
 * replaces one, and drops only its own when it ends, so two runs against one Postgres cannot
 * touch each other. `TEST_DATABASE_URL` still names `portfolytics_test`; the run reads only
 * its address and credentials and never opens that database.
 *
 * A run that is killed outright leaves its databases behind. No run ever drops another run's
 * databases, since it cannot tell a dead run from a slow one; recreate the throwaway Postgres
 * to clear them (`docker compose -p portfolytics up -d --force-recreate postgres-test`).
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { PrismaClient } from "@prisma/client";
import type { TestProject } from "vitest/node";
import { TEST_DATABASE, runOf, templateDatabase } from "../helpers/test-database";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));

function baseUrl(): URL {
  const raw = process.env.TEST_DATABASE_URL;
  if (!raw) throw new Error("TEST_DATABASE_URL must point to the portfolytics_test database");
  const url = new URL(raw);
  if (url.pathname.replace(/^\//, "") !== TEST_DATABASE) {
    throw new Error("Refusing to run: TEST_DATABASE_URL must name the portfolytics_test database");
  }
  return url;
}

function urlOf(database: string): string {
  const url = baseUrl();
  url.pathname = `/${database}`;
  return url.toString();
}

async function withMaintenance<T>(run: (admin: PrismaClient) => Promise<T>): Promise<T> {
  const admin = new PrismaClient({ datasourceUrl: urlOf("postgres") });
  try {
    return await run(admin);
  } finally {
    await admin.$disconnect();
  }
}

/** A run id: the time it started, in base 36 (so a listing sorts by age), and four random hex digits. */
function newRun(): string {
  return `${Date.now().toString(36).padStart(9, "0")}${randomBytes(2).toString("hex")}`;
}

/** The databases that carry this run's id, and no others. */
async function databasesOf(admin: PrismaClient, run: string): Promise<string[]> {
  const rows = await admin.$queryRaw<Array<{ datname: string }>>`SELECT datname FROM pg_database WHERE datname LIKE 'portfolytics\_test\_r%'`;
  return rows.map((row) => row.datname).filter((name) => runOf(name) === run);
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const run = newRun();
  const template = templateDatabase(run);
  if (runOf(template) !== run) throw new Error("The run's template name is not one a run may make");

  await withMaintenance(async (admin) => {
    await admin.$executeRawUnsafe(`CREATE DATABASE "${template}"`);
  });

  const address = urlOf(template);
  const migrated = spawnSync(process.execPath, ["node_modules/prisma/build/index.js", "migrate", "deploy"], {
    cwd: ROOT,
    env: { ...process.env, DATABASE_URL: address, DIRECT_DATABASE_URL: address, CHECKPOINT_DISABLE: "1" },
    encoding: "utf8"
  });
  if (migrated.status !== 0) {
    throw new Error(`The migrations did not apply to an empty database:\n${migrated.stdout}\n${migrated.stderr}`);
  }

  project.provide("integrationRun", run);

  return async () => {
    await withMaintenance(async (admin) => {
      for (const database of await databasesOf(admin, run)) {
        await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
      }
    });
  };
}

declare module "vitest" {
  export interface ProvidedContext {
    integrationRun: string;
  }
}
