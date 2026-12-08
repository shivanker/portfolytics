import { configDefaults, defineConfig } from "vitest/config";
import { reporters } from "./tests/shards/reporters";
import { BalancedSequencer } from "./tests/shards/sequencer";

const exclude = [...configDefaults.exclude, "tests/integration/**"];

/**
 * Two projects, split by extension, that differ in one thing. Component tests (`.test.tsx`,
 * every one of them in jsdom) render whole pages and time out when the machine is busy, so a
 * failed one gets one more attempt, which `tests/shards/retry-reporter.ts` reports. Every other
 * unit test runs once.
 */
export default defineConfig({
  test: {
    environment: "node",
    globals: true,
    reporters: reporters(),
    // `--shard=<index>/<count>` takes one balanced shard (CI runs the suite as several jobs).
    sequence: { sequencer: BalancedSequencer },
    coverage: {
      provider: "v8",
      reporter: ["text", "html"]
    },
    projects: [
      { extends: true, test: { name: "unit", include: ["**/*.{test,spec}.?(c|m)[jt]s"], exclude } },
      { extends: true, test: { name: "components", include: ["**/*.{test,spec}.?(c|m)[jt]sx"], exclude, retry: 1 } }
    ]
  },
  resolve: {
    alias: {
      "@": new URL("./src", import.meta.url).pathname
    }
  }
});
