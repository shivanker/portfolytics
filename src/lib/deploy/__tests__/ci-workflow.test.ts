/**
 * The CI workflow's own invariants (docs/ARCHITECTURE.md "Continuous Integration"). CI is
 * split into jobs that run at once and suites that run as shards, so these hold what a single
 * serial job gave for free: nothing is deployed unless every job passed, no shard count is
 * written in two places, and the build leaves out its type check only where another job makes it.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ALONE } from "../../../../tests/integration/setup/workers";
import { PHASES } from "../../../../scripts/ci/shard-evidence";

const ROOT = process.cwd();
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), "utf8");

/** The workflow without its comment lines, so a command is matched only where it runs. */
const ci = read(".github/workflows/ci.yml")
  .split("\n")
  .filter((line) => !/^\s*#/.test(line))
  .join("\n");
const deploy = read(".github/workflows/deploy.yml");

/** Each job's text, by id: the lines from its two-space key to the next one. */
function jobsOf(workflow: string): Map<string, string> {
  const body = workflow.slice(workflow.indexOf("\njobs:\n") + "\njobs:\n".length);
  const jobs = new Map<string, string>();
  let current: string | null = null;
  for (const line of body.split("\n")) {
    const key = /^ {2}([A-Za-z][\w-]*):\s*$/.exec(line);
    if (key) {
      current = key[1];
      jobs.set(current, "");
    } else if (current !== null) {
      jobs.set(current, `${jobs.get(current)}${line}\n`);
    }
  }
  return jobs;
}

const jobs = jobsOf(ci);
const GATE = "passed";
const GATE_NAME = "CI passed";

describe("the CI workflow", () => {
  it("has the jobs this file knows", () => {
    expect([...jobs.keys()].sort()).toEqual(["alone", "build", "integration", "lint", "passed", "typecheck", "unit"]);
  });

  it("ends in one job that needs every other job, always runs, and fails unless each succeeded", () => {
    const gate = jobs.get(GATE)!;
    expect(gate).toContain(`name: ${GATE_NAME}\n`);
    const needs = /^ {4}needs: \[([^\]]+)\]$/m.exec(gate)![1].split(",").map((name) => name.trim());
    expect(needs.sort()).toEqual([...jobs.keys()].filter((id) => id !== GATE).sort());
    expect(gate).toMatch(/^ {4}if: always\(\)$/m);
    expect(gate).toContain("NEEDS: ${{ toJSON(needs) }}");
    expect(gate).toContain('select(.value.result != "success")');
    expect(gate).toContain("node scripts/ci/shard-evidence.ts verify evidence");
    // No job may be allowed to fail, and only the gate may carry a condition of its own.
    expect(ci).not.toContain("continue-on-error");
    for (const [id, text] of jobs) if (id !== GATE) expect([id, /^ {4}if:/m.test(text)]).toEqual([id, false]);
  });

  it("is what the deploy workflow asks for: a successful run of ci.yml for a push to main, and its last job", () => {
    expect(deploy).toContain("actions/workflows/ci.yml/runs?head_sha=$GITHUB_SHA&event=push&branch=main&status=success");
    expect(deploy).toContain(`select(.name == "${GATE_NAME}")`);
    expect(ci).toMatch(/^on:\n {2}push:\n {4}branches: \[main\]\n/m);
  });

  it("writes each suite's number of shards once: the matrix, which every command reads", () => {
    const shardFlags = [...ci.matchAll(/--shard=(.+)$/gm)].map((match) => match[1]);
    expect(ci.split("--shard=")).toHaveLength(3);
    expect(shardFlags).toHaveLength(2);
    for (const flag of shardFlags) expect(flag).toBe("${{ matrix.shard }}/${{ strategy.job-total }}");
    for (const id of ["unit", "integration"]) {
      const text = jobs.get(id)!;
      expect([id, /^ {8}shard: \[1(, \d+)*\]$/m.test(text)]).toEqual([id, true]);
      const listed = /^ {8}shard: \[([^\]]+)\]$/m.exec(text)![1].split(",").map((n) => Number(n.trim()));
      expect(listed).toEqual(listed.map((_, i) => i + 1));
      expect(text).toMatch(/shard-evidence\.ts record \w+ \w+ \$\{\{ matrix\.shard \}\} \$\{\{ strategy\.job-total \}\} /);
    }
  });

  it("runs every phase of each suite, and the files that run alone exist", () => {
    const recorded = [...ci.matchAll(/shard-evidence\.ts record (\w+) (\w+) /g)].map((match) => `${match[1]} ${match[2]}`);
    const wanted = Object.entries(PHASES).flatMap(([suite, phases]) => phases.map((phase) => `${suite} ${phase}`));
    expect(recorded.sort()).toEqual(wanted.sort());
    expect(jobs.get("integration")).toContain("INTEGRATION_ONLY: parallel");
    expect(jobs.get("alone")).toContain("INTEGRATION_ONLY: alone");
    // The files that time database work get a Postgres with default settings; the shards a throwaway one.
    expect(jobs.get("alone")).not.toMatch(/fsync|tmpfs|synchronous_commit/);
    expect(jobs.get("integration")).toContain("--tmpfs /var/lib/postgresql/data");
    expect(ALONE.length).toBeGreaterThan(0);
    for (const file of ALONE) expect([file, fs.existsSync(path.join(ROOT, file))]).toEqual([file, true]);
    const script = read("scripts/test-integration.sh");
    expect(script).toMatch(/\nINTEGRATION_ONLY=parallel run_vitest\nINTEGRATION_ONLY=alone run_vitest\n$/);
    // Each database job runs against the server it started, and every shard writes the report its record is read from.
    for (const id of ["integration", "alone"]) expect([id, jobs.get(id)!.includes("TEST_DATABASE_URL: ${{ env.CI_POSTGRES }}")]).toEqual([id, true]);
    expect(ci).toContain("CI_POSTGRES: postgresql://portfolytics:portfolytics@127.0.0.1:5443/portfolytics_test?schema=public");
    for (const id of ["unit", "integration", "alone"]) expect([id, jobs.get(id)!.includes("VITEST_JSON_REPORT: evidence/report.json")]).toEqual([id, true]);
  });

  it("retries only component tests and tests marked as timed, once, and never a whole suite", () => {
    const unit = read("vitest.config.ts");
    expect(unit.split("retry:")).toHaveLength(2);
    expect(unit).toMatch(/name: "components", include: \["\*\*\/\*\.\{test,spec\}\.\?\(c\|m\)\[jt\]sx"\], exclude, retry: 1 \}/);
    expect(read("vitest.integration.config.ts")).not.toContain("retry");
    expect(read("tests/integration/helpers/timed.ts")).toContain("export const TIMED = { retry: 1 } as const;");
    const marked = fs
      .readdirSync(path.join(ROOT, "tests/integration"))
      .filter((name) => name.endsWith(".test.ts") && /\bTIMED\b/.test(read(`tests/integration/${name}`)))
      .sort();
    expect(marked).toEqual(["analytics-latency.test.ts", "statement-upload.test.ts"]);
  });

  it("leaves the build's type check out only in the build job, beside a job that makes the same check", () => {
    const SWITCH = "CI_TYPES_CHECKED_IN_OWN_JOB";
    expect(ci.split(SWITCH)).toHaveLength(2);
    expect(jobs.get("build")).toContain(`${SWITCH}: "1"`);
    const typecheck = jobs.get("typecheck")!;
    expect(typecheck.indexOf("npx next typegen")).toBeGreaterThan(-1);
    expect(typecheck.indexOf("npm run typecheck")).toBeGreaterThan(typecheck.indexOf("npx next typegen"));
    // Nothing a deployment's build reads sets it, and the config ignores it on Vercel.
    for (const file of ["vercel.json", "package.json", ".github/workflows/deploy.yml"]) expect([file, read(file).includes(SWITCH)]).toEqual([file, false]);
    const config = read("next.config.mjs");
    expect(config).toContain(`process.env.GITHUB_ACTIONS === "true" && process.env.${SWITCH} === "1" && !process.env.VERCEL`);
    expect(config).toContain("typescript: { ignoreBuildErrors: typesCheckedInItsOwnJob }");
  });
});
