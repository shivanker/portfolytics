import { describe, expect, it } from "vitest";
import { evidenceOf, expectedFiles, problemsIn, suiteOf, type ShardEvidence } from "../../scripts/ci/shard-evidence";

const ran = (file: string, status = "passed", tests = 3) => ({ file, status, tests });

const expected = {
  unit: ["src/a.test.ts", "src/b.test.tsx"],
  integration: ["tests/integration/c.test.ts", "tests/integration/d.test.ts"]
};

const complete = (): ShardEvidence[] => [
  { suite: "unit", phase: "all", index: 1, total: 2, files: [ran("src/a.test.ts")] },
  { suite: "unit", phase: "all", index: 2, total: 2, files: [ran("src/b.test.tsx")] },
  { suite: "integration", phase: "parallel", index: 1, total: 1, files: [ran("tests/integration/c.test.ts")] },
  { suite: "integration", phase: "alone", index: 1, total: 1, files: [ran("tests/integration/d.test.ts")] }
];

describe("the evidence that CI's shards ran every test file once", () => {
  it("sorts tracked files into the two suites by the names vitest runs", () => {
    expect(
      expectedFiles(["src/a.test.ts", "src/b.spec.tsx", "src/c.ts", "tests/integration/d.test.ts", "tests/integration/helpers/e.ts", "docs/f.test.mjs", "src/test.ts"])
    ).toEqual({ unit: ["src/a.test.ts", "src/b.spec.tsx", "docs/f.test.mjs"], integration: ["tests/integration/d.test.ts"] });
    expect(suiteOf("src/a.test.ts.snap")).toBeNull();
  });

  it("finds nothing wrong when every file ran once, in the shards that exist, and passed", () => {
    expect(problemsIn(expected, complete())).toEqual([]);
  });

  it("names a file no shard ran, and a file two shards ran", () => {
    const missing = complete();
    missing[1].files = [];
    expect(problemsIn(expected, missing)).toEqual(["unit: src/b.test.tsx did not run in any shard"]);
    const twice = complete();
    twice[1].files.push(ran("src/a.test.ts"));
    expect(problemsIn(expected, twice)).toEqual(["unit: src/a.test.ts ran in 2 shards"]);
  });

  it("names a shard that never reported, one that reported twice, and shards that disagree on the count", () => {
    const absent = complete().filter((shard) => !(shard.suite === "unit" && shard.index === 2));
    expect(problemsIn(expected, absent)).toEqual(["unit: shards 1 reported, of 1, 2", "unit: src/b.test.tsx did not run in any shard"]);
    const repeated = complete();
    repeated[1] = { ...repeated[0], files: [ran("src/b.test.tsx")] };
    expect(problemsIn(expected, repeated)).toEqual(["unit: shards 1, 1 reported, of 1, 2"]);
    const disagree = complete();
    disagree[1].total = 3;
    expect(problemsIn(expected, disagree)).toEqual(["unit: the shards disagree on how many there are (2, 3)"]);
  });

  it("needs every phase of a suite: the files that run alone are not covered by the parallel shards", () => {
    expect(problemsIn(expected, complete().filter((shard) => shard.phase !== "alone"))).toEqual([
      "integration (alone): no shard reported",
      "integration: tests/integration/d.test.ts did not run in any shard"
    ]);
    expect(problemsIn(expected, complete().filter((shard) => shard.suite === "unit"))).toEqual([
      "integration (parallel): no shard reported",
      "integration (alone): no shard reported",
      "integration: tests/integration/c.test.ts did not run in any shard",
      "integration: tests/integration/d.test.ts did not run in any shard"
    ]);
    const unknown = complete();
    unknown[3].phase = "later";
    expect(problemsIn(expected, unknown)).toEqual(["integration: there is no phase 'later'", "integration (alone): no shard reported"]);
  });

  it("names a file that did not pass, ran no tests, belongs to the other suite, or is not tracked", () => {
    const failed = complete();
    failed[0].files = [ran("src/a.test.ts", "failed")];
    expect(problemsIn(expected, failed)).toEqual(["unit: src/a.test.ts failed"]);
    const empty = complete();
    empty[0].files = [ran("src/a.test.ts", "passed", 0)];
    expect(problemsIn(expected, empty)).toEqual(["unit: src/a.test.ts ran no tests"]);
    const foreign = complete();
    foreign[0].files.push(ran("tests/integration/c.test.ts"));
    expect(problemsIn(expected, foreign)).toEqual(["unit: tests/integration/c.test.ts is not one of this suite's test files"]);
    const both = complete();
    both[3].files.push(ran("tests/integration/c.test.ts"));
    expect(problemsIn(expected, both)).toEqual(["integration: tests/integration/c.test.ts ran in 2 shards"]);
    const untracked = complete();
    untracked[0].files.push(ran("src/z.test.ts"));
    expect(problemsIn(expected, untracked)).toEqual(["unit: src/z.test.ts ran but git does not track it"]);
  });

  it("refuses a suite with no tracked test files", () => {
    expect(problemsIn({ unit: [], integration: expected.integration }, complete().filter((shard) => shard.suite === "integration"))).toEqual([
      "unit: no shard reported",
      "unit: git tracks no test files"
    ]);
  });

  it("reads a vitest report into file names relative to the repository", () => {
    const report = { testResults: [{ name: "/work/repo/src/a.test.ts", status: "passed", assertionResults: [{}, {}] }] };
    expect(evidenceOf("unit", "all", 2, 4, report, "/work/repo")).toEqual({
      suite: "unit",
      phase: "all",
      index: 2,
      total: 4,
      files: [{ file: "src/a.test.ts", status: "passed", tests: 2 }]
    });
    expect(() => evidenceOf("unit", "all", 5, 4, report, "/work/repo")).toThrow("no shard 5 of 4");
    expect(() => evidenceOf("unit", "all", 0, 4, report, "/work/repo")).toThrow("no shard 0 of 4");
    expect(() => evidenceOf("unit", "alone", 1, 1, report, "/work/repo")).toThrow("no phase 'alone'");
  });
});
