/**
 * Splits a suite's test files into shards of about equal running time, for the CI jobs that
 * each run one shard (`--shard=<index>/<count>`). Pure: the same files, count, and weights
 * give the same shards on every machine, which is what lets separate jobs each take one and
 * together run every file exactly once.
 *
 * The weights (`weights.json`, milliseconds per file, hooks included, from a CI run's log) only
 * balance the shards. A file with no weight gets `DEFAULT_WEIGHT_MS`; a stale weight costs
 * balance and nothing else.
 */
export const DEFAULT_WEIGHT_MS = 150;
/** What starting a file costs before its first test: its process, its imports, its environment. */
export const FILE_OVERHEAD_MS = 600;

/** Order by UTF-16 code unit, never by locale: every job must sort the files identically. */
const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function partition(files: readonly string[], count: number, weights: Readonly<Record<string, number>>): string[][] {
  if (!Number.isInteger(count) || count < 1) throw new Error(`A suite is split into a whole number of shards, not ${count}`);
  const unique = [...new Set(files)];
  if (unique.length !== files.length) throw new Error("A test file is listed twice");
  const weightOf = (file: string): number => {
    const weight = Object.hasOwn(weights, file) ? weights[file] : DEFAULT_WEIGHT_MS;
    return Number.isFinite(weight) && weight > 0 ? weight : DEFAULT_WEIGHT_MS;
  };
  const heaviestFirst = unique.sort((a, b) => weightOf(b) - weightOf(a) || byCodeUnit(a, b));
  const shards: string[][] = Array.from({ length: count }, () => []);
  const load: number[] = new Array(count).fill(0);
  for (const file of heaviestFirst) {
    let lightest = 0;
    for (let i = 1; i < count; i += 1) if (load[i] < load[lightest]) lightest = i;
    shards[lightest].push(file);
    load[lightest] += weightOf(file) + FILE_OVERHEAD_MS;
  }
  assertPartition(files, shards);
  return shards;
}

/** Every file is in exactly one shard, and no shard holds anything else. */
export function assertPartition(files: readonly string[], shards: readonly (readonly string[])[]): void {
  const seen = new Set<string>();
  for (const shard of shards) {
    for (const file of shard) {
      if (seen.has(file)) throw new Error(`${file} is in two shards`);
      seen.add(file);
    }
  }
  const wanted = new Set(files);
  if (seen.size !== wanted.size) throw new Error(`The shards hold ${seen.size} files of ${wanted.size}`);
  for (const file of wanted) if (!seen.has(file)) throw new Error(`${file} is in no shard`);
}
