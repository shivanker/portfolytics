/**
 * Evidence that CI's shards together ran every test file exactly once.
 *
 *   record <suite> <phase> <index> <total> <vitest-json-report> <out-file>
 *     In a shard's job, after its tests passed: writes which files the shard ran.
 *   verify <directory-of-evidence-files>
 *     In CI's last job: compares all the shards' evidence with the test files git tracks.
 *
 * The expected list comes from `git ls-files`, not from vitest or the code that splits the
 * shards, so a file left out by a config, a split, or a job that never ran is caught here.
 *
 * Run by Node directly (`node scripts/ci/shard-evidence.ts`), which strips the types: no
 * imports beyond Node's own modules, and no syntax that needs compiling.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";

export type Suite = "unit" | "integration";
/** `notRun` is every test of the file that did not run and pass, by full name, with vitest's status for it. */
export type FileEvidence = { file: string; status: string; passed: number; notRun: Array<{ name: string; status: string }> };
export type ShardEvidence = { suite: Suite; phase: string; index: number; total: number; files: FileEvidence[] };

/**
 * The runs a suite is made of. Each phase is one or more shards that must all report; the
 * Postgres suite has the files that run several at a time and the files that run alone
 * (`ALONE` in `tests/integration/setup/workers.ts`).
 */
export const PHASES: Record<Suite, readonly string[]> = { unit: ["all"], integration: ["parallel", "alone"] };

/** What vitest runs by default: `**\/*.{test,spec}.?(c|m)[jt]s?(x)`. */
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;
const INTEGRATION_DIR = "tests/integration/";
const ALONE_FILE = "tests/integration/setup/alone.json";
const ALLOWED_SKIPS_FILE = "tests/shards/allowed-skips.json";

/** The tests CI may skip, by file and full name, and why; every other test that does not run and pass fails the run. */
export type AllowedSkips = Readonly<Record<string, { tests: readonly string[]; reason: string }>>;

export function suiteOf(file: string): Suite | null {
  if (!TEST_FILE.test(file)) return null;
  return file.startsWith(INTEGRATION_DIR) ? "integration" : "unit";
}

export function expectedFiles(tracked: readonly string[]): Record<Suite, string[]> {
  const expected: Record<Suite, string[]> = { unit: [], integration: [] };
  for (const file of tracked) {
    const suite = suiteOf(file);
    if (suite) expected[suite].push(file);
  }
  return expected;
}

type VitestReport = { testResults: Array<{ name: string; status: string; assertionResults: Array<{ status: string; fullName: string }> }> };

export function evidenceOf(suite: Suite, phase: string, index: number, total: number, report: VitestReport, root: string): ShardEvidence {
  if (!PHASES[suite].includes(phase)) throw new Error(`The ${suite} suite has no phase '${phase}'`);
  if (!Number.isInteger(index) || !Number.isInteger(total) || index < 1 || index > total) {
    throw new Error(`There is no shard ${index} of ${total}`);
  }
  // Vitest lists a skipped or todo test beside the ones that ran, and calls its file passed.
  const files = report.testResults.map((result) => ({
    file: relative(root, result.name).split(sep).join("/"),
    status: result.status,
    passed: result.assertionResults.filter((test) => test.status === "passed").length,
    notRun: result.assertionResults.filter((test) => test.status !== "passed").map((test) => ({ name: test.fullName, status: test.status }))
  }));
  return { suite, phase, index, total, files };
}

/**
 * Every problem found, in words; an empty list means every tracked test file ran once, in the
 * phase it belongs to, and every one of its tests ran and passed. `alone` is the Postgres
 * files that run by themselves (`tests/integration/setup/alone.json`); `allowedSkips` is the
 * few tests CI cannot run (`tests/shards/allowed-skips.json`).
 */
export function problemsIn(
  expected: Record<Suite, readonly string[]>,
  evidence: readonly ShardEvidence[],
  alone: readonly string[],
  allowedSkips: AllowedSkips = {}
): string[] {
  const problems: string[] = [];
  const tracked = new Set([...expected.unit, ...expected.integration]);
  for (const file of Object.keys(allowedSkips)) {
    if (!tracked.has(file)) problems.push(`${file} may skip tests but is not a tracked test file`);
  }
  for (const file of alone) {
    if (!expected.integration.includes(file)) problems.push(`integration (alone): ${file} is not a tracked test file`);
  }
  for (const shard of evidence) {
    if (shard.suite !== "integration") continue;
    for (const entry of shard.files) {
      const runsAlone = alone.includes(entry.file);
      if (shard.phase === "alone" && !runsAlone) problems.push(`integration (alone): ${entry.file} ran alone but is not in the list of files that do`);
      if (shard.phase === "parallel" && runsAlone) problems.push(`integration (parallel): ${entry.file} must run alone`);
    }
  }
  for (const suite of ["unit", "integration"] as const) {
    const shards = evidence.filter((shard) => shard.suite === suite);
    for (const shard of shards) {
      if (!PHASES[suite].includes(shard.phase)) problems.push(`${suite}: there is no phase '${shard.phase}'`);
    }
    for (const phase of PHASES[suite]) {
      const label = PHASES[suite].length === 1 ? suite : `${suite} (${phase})`;
      const reported = shards.filter((shard) => shard.phase === phase);
      const totals = [...new Set(reported.map((shard) => shard.total))];
      if (reported.length === 0) {
        problems.push(`${label}: no shard reported`);
      } else if (totals.length !== 1) {
        problems.push(`${label}: the shards disagree on how many there are (${totals.join(", ")})`);
      } else {
        const indexes = reported.map((shard) => shard.index).sort((a, b) => a - b);
        const wanted = Array.from({ length: totals[0] }, (_, i) => i + 1);
        if (indexes.join(",") !== wanted.join(",")) {
          problems.push(`${label}: shards ${indexes.join(", ")} reported, of ${wanted.join(", ")}`);
        }
      }
    }
    const runs = new Map<string, number>();
    for (const shard of shards) {
      for (const entry of shard.files) {
        runs.set(entry.file, (runs.get(entry.file) ?? 0) + 1);
        if (suiteOf(entry.file) !== suite) problems.push(`${suite}: ${entry.file} is not one of this suite's test files`);
        if (entry.status !== "passed") problems.push(`${suite}: ${entry.file} ${entry.status}`);
        if (entry.passed < 1) problems.push(`${suite}: ${entry.file} ran no tests`);
        // Only a skip is ever allowed, only of a test named in the list, and each name once:
        // two tests can share a full name, and one allowance does not cover both.
        const unused = Object.hasOwn(allowedSkips, entry.file) ? [...allowedSkips[entry.file].tests] : [];
        for (const test of entry.notRun) {
          const allowance = test.status === "skipped" ? unused.indexOf(test.name) : -1;
          if (allowance === -1) problems.push(`${suite}: ${entry.file}: "${test.name}" did not run and pass (${test.status})`);
          else unused.splice(allowance, 1);
        }
      }
    }
    const wantedFiles = new Set(expected[suite]);
    for (const file of wantedFiles) {
      const count = runs.get(file) ?? 0;
      if (count === 0) problems.push(`${suite}: ${file} did not run in any shard`);
      else if (count > 1) problems.push(`${suite}: ${file} ran in ${count} shards`);
    }
    for (const file of runs.keys()) {
      if (!wantedFiles.has(file) && suiteOf(file) === suite) problems.push(`${suite}: ${file} ran but git does not track it`);
    }
    if (wantedFiles.size === 0) problems.push(`${suite}: git tracks no test files`);
  }
  return problems;
}

function main(argv: readonly string[]): number {
  const [command, ...rest] = argv;
  if (command === "record" && rest.length === 6) {
    const [suite, phase, index, total, reportPath, out] = rest;
    if (suite !== "unit" && suite !== "integration") throw new Error("The suite is 'unit' or 'integration'");
    const report = JSON.parse(readFileSync(reportPath, "utf8")) as VitestReport;
    const evidence = evidenceOf(suite, phase, Number(index), Number(total), report, process.cwd());
    writeFileSync(out, `${JSON.stringify(evidence, null, 2)}\n`);
    process.stdout.write(`${suite} (${phase}) shard ${index} of ${total}: ${evidence.files.length} test files\n`);
    return 0;
  }
  if (command === "verify" && rest.length === 1) {
    const [directory] = rest;
    const evidence = readdirSync(directory)
      .filter((name) => name.endsWith(".json"))
      .sort()
      .map((name) => JSON.parse(readFileSync(join(directory, name), "utf8")) as ShardEvidence);
    const tracked = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\0").filter(Boolean);
    const expected = expectedFiles(tracked);
    const alone = JSON.parse(readFileSync(ALONE_FILE, "utf8")) as string[];
    const allowedSkips = JSON.parse(readFileSync(ALLOWED_SKIPS_FILE, "utf8")) as AllowedSkips;
    const problems = problemsIn(expected, evidence, alone, allowedSkips);
    for (const suite of ["unit", "integration"] as const) {
      const shards = evidence.filter((shard) => shard.suite === suite);
      const ran = shards.reduce((sum, shard) => sum + shard.files.length, 0);
      const tests = shards.reduce((sum, shard) => sum + shard.files.reduce((n, entry) => n + entry.passed, 0), 0);
      process.stdout.write(`${suite}: ${expected[suite].length} test files tracked, ${ran} ran in ${shards.length} shards, ${tests} tests passed\n`);
    }
    if (problems.length === 0) {
      for (const entry of evidence.flatMap((shard) => shard.files)) {
        for (const test of entry.notRun) process.stdout.write(`::notice::${entry.file}: "${test.name}" skipped, as allowed (${allowedSkips[entry.file].reason})\n`);
      }
      process.stdout.write("Every tracked test file ran exactly once, and every test in it ran and passed or is an allowed skip.\n");
      return 0;
    }
    for (const problem of problems) process.stderr.write(`::error::${problem}\n`);
    return 1;
  }
  process.stderr.write("usage: shard-evidence.ts record <suite> <phase> <index> <total> <report.json> <out.json> | verify <directory>\n");
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)));
}
