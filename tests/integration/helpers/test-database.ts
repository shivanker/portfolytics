/**
 * The one database an integration test file may touch. The run gives every test file a
 * database of its own (`tests/integration/setup/`) and records its name here; every file
 * refuses any other name before it deletes anything. A file loaded without the run's setup
 * may use only the throwaway `portfolytics_test`.
 */
export const TEST_DATABASE = "portfolytics_test";

/** Set by `setup/file.ts` in the process that runs one test file. */
export const ASSIGNED_DATABASE_ENV = "PORTFOLYTICS_TEST_DATABASE_ASSIGNED";

/** `portfolytics_test_r<run>_t` is a run's migrated template, `…_f<file>` one file's copy of it. */
const RUN_DATABASE = /^portfolytics_test_r([0-9a-z]{8,16})_(t|f[0-9a-f]{8})$/;

export const templateDatabase = (run: string): string => `${TEST_DATABASE}_r${run}_t`;
export const fileDatabase = (run: string, file: string): string => `${TEST_DATABASE}_r${run}_f${file}`;

/** The run a database belongs to, or null when the name is not one a run makes. */
export function runOf(name: string): string | null {
  return RUN_DATABASE.exec(name)?.[1] ?? null;
}

/** One test file's own database, never a run's template. */
export function isFileDatabase(name: string): boolean {
  return RUN_DATABASE.exec(name)?.[2].startsWith("f") === true;
}

export function isTestDatabase(name: string | null | undefined): boolean {
  const assigned = process.env[ASSIGNED_DATABASE_ENV];
  if (assigned === undefined || assigned === "") return name === TEST_DATABASE;
  return isFileDatabase(assigned) && name === assigned;
}
