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
 * A run that is killed leaves its databases behind. The next run drops those of runs that
 * began more than a day ago and that nothing is connected to.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { PrismaClient } from "@prisma/client";
import type { TestProject } from "vitest/node";
import { TEST_DATABASE, runOf, templateDatabase } from "../helpers/test-database";

const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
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

/** A run id begins with the time it started, in base 36, so a later run can tell its age. */
function newRun(): string {
  return `${Date.now().toString(36).padStart(9, "0")}${randomBytes(2).toString("hex")}`;
}

const startedAt = (run: string): number => parseInt(run.slice(0, 9), 36);

async function databasesOfRuns(admin: PrismaClient): Promise<Array<{ name: string; run: string; connections: number }>> {
  const rows = await admin.$queryRaw<Array<{ datname: string; connections: number }>>`
    SELECT d.datname, (SELECT count(*)::int FROM pg_stat_activity a WHERE a.datname = d.datname) AS connections
    FROM pg_database d WHERE d.datname LIKE 'portfolytics\_test\_r%'`;
  return rows.flatMap((row) => {
    const run = runOf(row.datname);
    return run === null ? [] : [{ name: row.datname, run, connections: row.connections }];
  });
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const run = newRun();
  const template = templateDatabase(run);
  if (runOf(template) !== run) throw new Error("The run's template name is not one a run may make");

  await withMaintenance(async (admin) => {
    for (const database of await databasesOfRuns(admin)) {
      const abandoned = database.run !== run && Date.now() - startedAt(database.run) > STALE_AFTER_MS && database.connections === 0;
      if (abandoned) await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${database.name}"`);
    }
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
      for (const database of await databasesOfRuns(admin)) {
        if (database.run === run) await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${database.name}" WITH (FORCE)`);
      }
    });
  };
}

declare module "vitest" {
  export interface ProvidedContext {
    integrationRun: string;
  }
}
