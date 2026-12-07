/**
 * The shape of an integration run. Every test file runs in a fresh process on a database of
 * its own, copied from the run's migrated template, so no file can see what another left
 * behind, whichever worker, shard, or order it runs in. `INTEGRATION_WORKERS` is how many
 * files run at once.
 *
 * `INTEGRATION_ONLY` picks a phase: `parallel` is every file but the ones in `ALONE`, and
 * `alone` is those, one at a time. Unset, the run takes whatever files it is given.
 */
import { availableParallelism } from "node:os";
import alone from "./alone.json";

/**
 * Files that hold database work to a wall-clock bound and so run one at a time with nothing
 * beside them, on a Postgres with its default settings on disk: under parallel load
 * `analytics-latency.test.ts` would fall back to its busy-host bound, and
 * `market-data-top-up.test.ts` times a claim and its writes, which a memory-backed server
 * without crash safety would make easier to meet. The list is `alone.json`, which CI's last
 * job also reads to check where each file ran.
 */
export const ALONE: readonly string[] = alone;

const MAX_WORKERS = 8;

export type Phase = "parallel" | "alone" | "given";

export function integrationPhase(): Phase {
  const only = process.env.INTEGRATION_ONLY;
  if (only === undefined || only === "") return "given";
  if (only === "parallel" || only === "alone") return only;
  throw new Error("INTEGRATION_ONLY is 'parallel' or 'alone'");
}

export function integrationWorkers(): number {
  if (integrationPhase() === "alone") return 1;
  const asked = process.env.INTEGRATION_WORKERS;
  if (asked !== undefined && asked !== "") {
    const count = Number(asked);
    if (!Number.isInteger(count) || count < 1 || count > MAX_WORKERS) {
      throw new Error(`INTEGRATION_WORKERS must be a whole number from 1 to ${MAX_WORKERS}`);
    }
    return count;
  }
  return Math.max(1, Math.min(4, availableParallelism()));
}
