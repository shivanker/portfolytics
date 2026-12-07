/**
 * Runs in the process of one test file, before the file is loaded: makes the file's own
 * database as a copy of the run's migrated template and points the file at it. The file then
 * starts from exactly the migrated schema and the rows the migrations seed, whatever ran
 * before it. Child processes a test starts inherit the same addresses.
 *
 * This file imports nothing from `src/`, so a test's `vi.mock` of an application module still
 * applies to everything the test loads.
 */
import { randomBytes } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, inject } from "vitest";
import { ASSIGNED_DATABASE_ENV, TEST_DATABASE, fileDatabase, isFileDatabase, runOf, templateDatabase } from "../helpers/test-database";

const base = process.env.TEST_DATABASE_URL;
if (!base) throw new Error("TEST_DATABASE_URL must point to the portfolytics_test database");
if (new URL(base).pathname.replace(/^\//, "") !== TEST_DATABASE) {
  throw new Error("Refusing to run: TEST_DATABASE_URL must name the portfolytics_test database");
}

const run = inject("integrationRun");
const database = fileDatabase(run, randomBytes(4).toString("hex"));
if (runOf(database) !== run || !isFileDatabase(database)) throw new Error("The file's database name is not one a run may make");

const urlOf = (name: string): string => {
  const url = new URL(base);
  url.pathname = `/${name}`;
  return url.toString();
};

const admin = new PrismaClient({ datasourceUrl: urlOf("postgres") });
try {
  // Never `IF NOT EXISTS` and never a drop first: a name already taken stops the file.
  await admin.$executeRawUnsafe(`CREATE DATABASE "${database}" TEMPLATE "${templateDatabase(run)}"`);
} finally {
  await admin.$disconnect();
}

const address = urlOf(database);
const own = new PrismaClient({ datasourceUrl: address });
try {
  const [connected] = await own.$queryRaw<Array<{ name: string }>>`SELECT current_database() AS name`;
  if (connected?.name !== database) throw new Error(`Refusing to run: connected to '${connected?.name}', not the file's own database`);
} finally {
  await own.$disconnect();
}

process.env[ASSIGNED_DATABASE_ENV] = database;
process.env.TEST_DATABASE_URL = address;
process.env.DATABASE_URL = address;
process.env.DIRECT_DATABASE_URL = address;

afterAll(async () => {
  const cleaner = new PrismaClient({ datasourceUrl: urlOf("postgres") });
  try {
    await cleaner.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
  } finally {
    await cleaner.$disconnect();
  }
});
