/**
 * The sequencer both vitest configs use: `--shard=<index>/<count>` takes one balanced shard
 * (`partition.ts`) in place of vitest's own split by path hash, which left one shard of four
 * with four times another's work. Without `--shard` nothing here runs, and the order of files
 * within a run is vitest's own.
 */
import { readFileSync } from "node:fs";
import { relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import { partition } from "./partition";

const weights = JSON.parse(readFileSync(fileURLToPath(new URL("./weights.json", import.meta.url)), "utf8")) as Record<string, number>;

export class BalancedSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { root, shard } = this.ctx.config;
    if (!shard) return files;
    const named = new Map<string, TestSpecification>();
    for (const spec of files) {
      const name = relative(root, spec.moduleId).split(sep).join("/");
      if (named.has(name)) throw new Error(`${name} is listed twice; shards cannot tell its two runs apart`);
      named.set(name, spec);
    }
    const mine = partition([...named.keys()], shard.count, weights)[shard.index - 1];
    if (!mine) throw new Error(`There is no shard ${shard.index} of ${shard.count}`);
    return mine.map((name) => named.get(name)!);
  }
}
