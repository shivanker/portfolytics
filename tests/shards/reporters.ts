/**
 * The reporters both vitest configs use: the default one, the one that names retried tests,
 * and, when `VITEST_JSON_REPORT` names a file, vitest's JSON report there (CI's shards record
 * what they ran from it, `scripts/ci/shard-evidence.ts`).
 */
import { fileURLToPath } from "node:url";

type ReporterEntry = string | [string, Record<string, unknown>];

export function reporters(): ReporterEntry[] {
  const list: ReporterEntry[] = ["default", fileURLToPath(new URL("./retry-reporter.ts", import.meta.url))];
  const report = process.env.VITEST_JSON_REPORT;
  if (report) list.push(["json", { outputFile: report }]);
  return list;
}
