import { configDefaults, defineConfig } from "vitest/config";
import { BalancedSequencer } from "./tests/shards/sequencer";

export default defineConfig({
  test: {
    environment: "node",
    globals: true,
    exclude: [...configDefaults.exclude, "tests/integration/**"],
    // `--shard=<index>/<count>` takes one balanced shard (CI runs the suite as several jobs).
    sequence: { sequencer: BalancedSequencer },
    coverage: {
      provider: "v8",
      reporter: ["text", "html"]
    }
  },
  resolve: {
    alias: {
      "@": new URL("./src", import.meta.url).pathname
    }
  }
});
