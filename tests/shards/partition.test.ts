import { describe, expect, it } from "vitest";
import { DEFAULT_WEIGHT_MS, FILE_OVERHEAD_MS, assertPartition, partition } from "./partition";

/** A small deterministic generator, so a failure names a case that can be run again. */
function generator(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

describe("splitting a suite into shards", () => {
  it("puts every file in exactly one shard, for any files, weights, and shard count (500 cases)", () => {
    const random = generator(20261207);
    for (let round = 0; round < 500; round += 1) {
      const files = Array.from({ length: Math.floor(random() * 60) }, (_, i) => `suite/${round}-${i}-${Math.floor(random() * 1e6)}.test.ts`);
      const weights: Record<string, number> = {};
      for (const file of files) {
        const roll = random();
        if (roll < 0.6) weights[file] = Math.floor(random() * 30_000);
        else if (roll < 0.7) weights[file] = [0, -5, Number.NaN, Number.POSITIVE_INFINITY][Math.floor(random() * 4)];
      }
      const count = 1 + Math.floor(random() * 9);
      const shards = partition(files, count, weights);
      expect(shards).toHaveLength(count);
      expect(shards.flat().sort()).toEqual([...files].sort());
      expect(new Set(shards.flat()).size).toBe(files.length);
    }
  });

  it("gives the same shards whatever order the files are found in", () => {
    const files = ["b.test.ts", "a.test.ts", "d.test.ts", "c.test.ts", "e.test.ts"];
    const weights = { "a.test.ts": 900, "b.test.ts": 900, "c.test.ts": 400 };
    const once = partition(files, 3, weights);
    expect(partition([...files].reverse(), 3, weights)).toEqual(once);
    expect(partition([...files].sort(), 3, weights)).toEqual(once);
  });

  it("balances by weight: the heaviest files go to different shards", () => {
    const shards = partition(["a", "b", "c", "d", "e", "f"], 2, { a: 10_000, b: 9000, c: 2000, d: 2000, e: 1000, f: 1000 });
    expect(shards).toEqual([
      ["a", "d", "f"],
      ["b", "c", "e"]
    ]);
  });

  it("weighs a file it has no measurement for at the default, and still runs it", () => {
    const shards = partition(["known", "new-1", "new-2"], 2, { known: DEFAULT_WEIGHT_MS * 2 + FILE_OVERHEAD_MS });
    expect(shards).toEqual([["known"], ["new-1", "new-2"]]);
  });

  it("refuses a file listed twice and a shard count that is not a whole number above zero", () => {
    expect(() => partition(["a", "a"], 2, {})).toThrow("listed twice");
    expect(() => partition(["a"], 0, {})).toThrow("whole number");
    expect(() => partition(["a"], 1.5, {})).toThrow("whole number");
  });

  it("the check itself refuses a missing file, a repeated file, and a file that was never listed", () => {
    expect(() => assertPartition(["a", "b"], [["a"], []])).toThrow("hold 1 files of 2");
    expect(() => assertPartition(["a", "b"], [["a"], ["a"]])).toThrow("in two shards");
    expect(() => assertPartition(["a", "b"], [["a"], ["c"]])).toThrow("is in no shard");
  });
});
