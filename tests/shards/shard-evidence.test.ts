import { describe, expect, it } from "vitest";
import { evidenceOf, expectedFiles, problemsIn, suiteOf, type ShardEvidence } from "../../scripts/ci/shard-evidence";

const expected = {
  unit: ["src/a.test.ts", "src/b.test.tsx"],
  integration: ["tests/integration/c.test.ts", "tests/integration/d.test.ts"]
};
const alone = ["tests/integration/d.test.ts"];

const skip = (name: string, status = "skipped") => ({ name, status });
const ran = (file: string, status = "passed", passed = 3, notRun: Array<{ name: string; status: string }> = []) => ({ file, status, passed, notRun });

const complete = (): ShardEvidence[] => [
  { suite: "unit", phase: "all", index: 1, total: 2, files: [ran("src/a.test.ts")] },
  { suite: "unit", phase: "all", index: 2, total: 2, files: [ran("src/b.test.tsx")] },
  { suite: "integration", phase: "parallel", index: 1, total: 1, files: [ran("tests/integration/c.test.ts")] },
  { suite: "integration", phase: "alone", index: 1, total: 1, files: [ran("tests/integration/d.test.ts")] }
];

const problems = (evidence: ShardEvidence[], tracked = expected, runAlone = alone) => problemsIn(tracked, evidence, runAlone);

describe("the evidence that CI's shards ran every test file once", () => {
  it("sorts tracked files into the two suites by the names vitest runs", () => {
    expect(
      expectedFiles(["src/a.test.ts", "src/b.spec.tsx", "src/c.ts", "tests/integration/d.test.ts", "tests/integration/helpers/e.ts", "docs/f.test.mjs", "src/test.ts"])
    ).toEqual({ unit: ["src/a.test.ts", "src/b.spec.tsx", "docs/f.test.mjs"], integration: ["tests/integration/d.test.ts"] });
    expect(suiteOf("src/a.test.ts.snap")).toBeNull();
  });

  it("finds nothing wrong when every file ran once, in the shards that exist, and passed", () => {
    expect(problems(complete())).toEqual([]);
  });

  it("names a file no shard ran, and a file two shards ran", () => {
    const missing = complete();
    missing[1].files = [];
    expect(problems(missing)).toEqual(["unit: src/b.test.tsx did not run in any shard"]);
    const twice = complete();
    twice[1].files.push(ran("src/a.test.ts"));
    expect(problems(twice)).toEqual(["unit: src/a.test.ts ran in 2 shards"]);
  });

  it("names a shard that never reported, one that reported twice, and shards that disagree on the count", () => {
    const absent = complete().filter((shard) => !(shard.suite === "unit" && shard.index === 2));
    expect(problems(absent)).toEqual(["unit: shards 1 reported, of 1, 2", "unit: src/b.test.tsx did not run in any shard"]);
    const repeated = complete();
    repeated[1] = { ...repeated[0], files: [ran("src/b.test.tsx")] };
    expect(problems(repeated)).toEqual(["unit: shards 1, 1 reported, of 1, 2"]);
    const disagree = complete();
    disagree[1].total = 3;
    expect(problems(disagree)).toEqual(["unit: the shards disagree on how many there are (2, 3)"]);
  });

  it("needs every phase of a suite: the files that run alone are not covered by the parallel shards", () => {
    expect(problems(complete().filter((shard) => shard.phase !== "alone"))).toEqual([
      "integration (alone): no shard reported",
      "integration: tests/integration/d.test.ts did not run in any shard"
    ]);
    expect(problems(complete().filter((shard) => shard.suite === "unit"))).toEqual([
      "integration (parallel): no shard reported",
      "integration (alone): no shard reported",
      "integration: tests/integration/c.test.ts did not run in any shard",
      "integration: tests/integration/d.test.ts did not run in any shard"
    ]);
    const unknown = complete();
    unknown[3].phase = "later";
    expect(problems(unknown)).toEqual(["integration: there is no phase 'later'", "integration (alone): no shard reported"]);
  });

  it("holds each Postgres file to its phase: a file that must run alone ran alone, and no other did", () => {
    const swapped = complete();
    swapped[2].files = [ran("tests/integration/d.test.ts")];
    swapped[3].files = [ran("tests/integration/c.test.ts")];
    expect(problems(swapped)).toEqual([
      "integration (parallel): tests/integration/d.test.ts must run alone",
      "integration (alone): tests/integration/c.test.ts ran alone but is not in the list of files that do"
    ]);
    expect(problems(complete(), expected, ["tests/integration/gone.test.ts"])).toEqual([
      "integration (alone): tests/integration/gone.test.ts is not a tracked test file",
      "integration (alone): tests/integration/d.test.ts ran alone but is not in the list of files that do"
    ]);
  });

  it("names a file that did not pass, ran no tests, has tests that did not run, belongs to the other suite, or is not tracked", () => {
    const failed = complete();
    failed[0].files = [ran("src/a.test.ts", "failed")];
    expect(problems(failed)).toEqual(["unit: src/a.test.ts failed"]);
    const empty = complete();
    empty[0].files = [ran("src/a.test.ts", "passed", 0)];
    expect(problems(empty)).toEqual(["unit: src/a.test.ts ran no tests"]);
    const skipped = complete();
    skipped[0].files = [ran("src/a.test.ts", "passed", 2, [skip("a needs a tool")])];
    expect(problems(skipped)).toEqual(['unit: src/a.test.ts: "a needs a tool" did not run and pass (skipped)']);
    const allSkipped = complete();
    allSkipped[0].files = [ran("src/a.test.ts", "passed", 0, [skip("a one"), skip("a two", "todo")])];
    expect(problems(allSkipped)).toEqual([
      "unit: src/a.test.ts ran no tests",
      'unit: src/a.test.ts: "a one" did not run and pass (skipped)',
      'unit: src/a.test.ts: "a two" did not run and pass (todo)'
    ]);
    const foreign = complete();
    foreign[0].files.push(ran("tests/integration/c.test.ts"));
    expect(problems(foreign)).toEqual(["unit: tests/integration/c.test.ts is not one of this suite's test files"]);
    const both = complete();
    both[2].files.push(ran("tests/integration/c.test.ts"));
    expect(problems(both)).toEqual(["integration: tests/integration/c.test.ts ran in 2 shards"]);
    const untracked = complete();
    untracked[0].files.push(ran("src/z.test.ts"));
    expect(problems(untracked)).toEqual(["unit: src/z.test.ts ran but git does not track it"]);
  });

  it("allows a skip only of the test that is written down, by name, in its file, and only as a skip", () => {
    const allowed = { "src/a.test.ts": { tests: ["a needs a tool"], reason: "the runner lacks the tool" } };
    const named = complete();
    named[0].files = [ran("src/a.test.ts", "passed", 2, [skip("a needs a tool")])];
    expect(problemsIn(expected, named, alone, allowed)).toEqual([]);
    const another = complete();
    another[0].files = [ran("src/a.test.ts", "passed", 2, [skip("a needs a pipe")])];
    expect(problemsIn(expected, another, alone, allowed)).toEqual(['unit: src/a.test.ts: "a needs a pipe" did not run and pass (skipped)']);
    const both = complete();
    both[0].files = [ran("src/a.test.ts", "passed", 2, [skip("a needs a tool"), skip("a needs a pipe")])];
    expect(problemsIn(expected, both, alone, allowed)).toEqual(['unit: src/a.test.ts: "a needs a pipe" did not run and pass (skipped)']);
    const twice = complete();
    twice[0].files = [ran("src/a.test.ts", "passed", 2, [skip("a needs a tool"), skip("a needs a tool")])];
    expect(problemsIn(expected, twice, alone, allowed)).toEqual(['unit: src/a.test.ts: "a needs a tool" did not run and pass (skipped)']);
    const todo = complete();
    todo[0].files = [ran("src/a.test.ts", "passed", 2, [skip("a needs a tool", "todo")])];
    expect(problemsIn(expected, todo, alone, allowed)).toEqual(['unit: src/a.test.ts: "a needs a tool" did not run and pass (todo)']);
    const elsewhere = complete();
    elsewhere[1].files = [ran("src/b.test.tsx", "passed", 2, [skip("a needs a tool")])];
    expect(problemsIn(expected, elsewhere, alone, allowed)).toEqual(['unit: src/b.test.tsx: "a needs a tool" did not run and pass (skipped)']);
    expect(problemsIn(expected, complete(), alone, { "src/gone.test.ts": { tests: ["x"], reason: "renamed" } })).toEqual([
      "src/gone.test.ts may skip tests but is not a tracked test file"
    ]);
  });

  it("refuses a suite with no tracked test files", () => {
    expect(problems(complete().filter((shard) => shard.suite === "integration"), { unit: [], integration: expected.integration })).toEqual([
      "unit: no shard reported",
      "unit: git tracks no test files"
    ]);
  });

  it("reads a vitest report into file names relative to the repository, counting only tests that passed", () => {
    const report = {
      testResults: [
        {
          name: "/work/repo/src/a.test.ts",
          status: "passed",
          assertionResults: [
            { status: "passed", fullName: "a one" },
            { status: "passed", fullName: "a two" },
            { status: "skipped", fullName: "a three" },
            { status: "todo", fullName: "a four" }
          ]
        }
      ]
    };
    expect(evidenceOf("unit", "all", 2, 4, report, "/work/repo")).toEqual({
      suite: "unit",
      phase: "all",
      index: 2,
      total: 4,
      files: [
        {
          file: "src/a.test.ts",
          status: "passed",
          passed: 2,
          notRun: [
            { name: "a three", status: "skipped" },
            { name: "a four", status: "todo" }
          ]
        }
      ]
    });
    expect(() => evidenceOf("unit", "all", 5, 4, report, "/work/repo")).toThrow("no shard 5 of 4");
    expect(() => evidenceOf("unit", "all", 0, 4, report, "/work/repo")).toThrow("no shard 0 of 4");
    expect(() => evidenceOf("unit", "alone", 1, 1, report, "/work/repo")).toThrow("no phase 'alone'");
  });
});
