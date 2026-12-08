import { configDefaults, defineConfig } from "vitest/config";
import { ALONE, integrationPhase, integrationWorkers } from "./tests/integration/setup/workers";
import { reporters } from "./tests/shards/reporters";
import { BalancedSequencer } from "./tests/shards/sequencer";

/**
 * Every test file runs in a fresh process on its own copy of the run's migrated template
 * (`tests/integration/setup/`), several files at a time. `scripts/test-integration.sh` runs
 * the files in `ALONE` afterwards, one at a time.
 */
const phase = integrationPhase();
const workers = integrationWorkers();

export default defineConfig({
  test: {
    environment: "node",
    globals: true,
    include: phase === "alone" ? [...ALONE] : ["tests/integration/**/*.test.ts"],
    exclude: phase === "parallel" ? [...configDefaults.exclude, ...ALONE] : configDefaults.exclude,
    reporters: reporters(),
    globalSetup: ["tests/integration/setup/global.ts"],
    setupFiles: ["tests/integration/setup/file.ts"],
    pool: "forks",
    poolOptions: { forks: { isolate: true } },
    fileParallelism: workers > 1,
    minWorkers: 1,
    maxWorkers: workers,
    sequence: { sequencer: BalancedSequencer },
    hookTimeout: 30_000,
    testTimeout: 30_000
  },
  resolve: {
    alias: {
      "@": new URL("./src", import.meta.url).pathname
    }
  }
});
