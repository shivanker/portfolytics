/**
 * Says which tests passed only on a retry. A few tests may be retried once (component tests,
 * which time out when the machine is busy, and the Postgres tests that hold work to a
 * wall-clock bound); a retry that was needed is never silent: it is printed at the end of the
 * run, and as a warning on the commit in CI, so a test that starts needing one is seen.
 */
import { relative, sep } from "node:path";
import type { Reporter, TestCase } from "vitest/node";

type Retried = { file: string; name: string; retries: number; state: string };

export default class RetryReporter implements Reporter {
  private readonly retried: Retried[] = [];

  onTestCaseResult(testCase: TestCase): void {
    const retries = testCase.diagnostic()?.retryCount ?? 0;
    if (retries === 0) return;
    const file = relative(process.cwd(), testCase.module.moduleId).split(sep).join("/");
    this.retried.push({ file, name: testCase.fullName, retries, state: testCase.result().state });
  }

  onTestRunEnd(): void {
    if (this.retried.length === 0) return;
    const annotate = process.env.GITHUB_ACTIONS === "true";
    const lines = this.retried.map(({ file, name, retries, state }) => {
      const text = `${file}: "${name}" ${state} after ${retries} ${retries === 1 ? "retry" : "retries"}`;
      return annotate ? `::warning file=${file}::${text}` : `  ${text}`;
    });
    process.stdout.write(`\n${annotate ? "" : "Tests that were retried:\n"}${lines.join("\n")}\n`);
  }
}
