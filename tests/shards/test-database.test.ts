import { afterEach, describe, expect, it } from "vitest";
import { ASSIGNED_DATABASE_ENV, fileDatabase, isFileDatabase, isTestDatabase, runOf, templateDatabase } from "../integration/helpers/test-database";

const RUN = "0mi9x2k4tab12";

afterEach(() => {
  delete process.env[ASSIGNED_DATABASE_ENV];
});

describe("the database an integration test file may touch", () => {
  it("is only portfolytics_test when the run's setup assigned nothing", () => {
    expect(isTestDatabase("portfolytics_test")).toBe(true);
    for (const name of ["portfolytics", "portfolytics_test2", "portfolytics_test_w1", fileDatabase(RUN, "0a1b2c3d"), templateDatabase(RUN), "", null, undefined]) {
      expect([name, isTestDatabase(name)]).toEqual([name, false]);
    }
  });

  it("is exactly the file's own database once one is assigned: not the template, another file's, or portfolytics_test", () => {
    const own = fileDatabase(RUN, "0a1b2c3d");
    process.env[ASSIGNED_DATABASE_ENV] = own;
    expect(isTestDatabase(own)).toBe(true);
    for (const name of ["portfolytics_test", templateDatabase(RUN), fileDatabase(RUN, "0a1b2c3e"), fileDatabase("0mi9x2k4tab13", "0a1b2c3d"), "portfolytics", "postgres", null]) {
      expect([name, isTestDatabase(name)]).toEqual([name, false]);
    }
  });

  it("accepts nothing when what was assigned is not a file's database", () => {
    for (const assigned of [templateDatabase(RUN), "portfolytics", "postgres", "portfolytics_test_w1"]) {
      process.env[ASSIGNED_DATABASE_ENV] = assigned;
      expect([assigned, isTestDatabase(assigned), isTestDatabase("portfolytics_test")]).toEqual([assigned, false, false]);
    }
  });

  it("tells a run's databases apart by its id and their kind", () => {
    expect(runOf(templateDatabase(RUN))).toBe(RUN);
    expect(runOf(fileDatabase(RUN, "0a1b2c3d"))).toBe(RUN);
    expect(isFileDatabase(fileDatabase(RUN, "0a1b2c3d"))).toBe(true);
    expect(isFileDatabase(templateDatabase(RUN))).toBe(false);
    for (const name of ["portfolytics_test", "portfolytics_test_r_t", `portfolytics_test_r${RUN}_fXYZ`, `portfolytics_test_r${RUN}_f0a1b2c3d; DROP`, `x_portfolytics_test_r${RUN}_t`]) {
      expect([name, runOf(name)]).toEqual([name, null]);
    }
  });
});
