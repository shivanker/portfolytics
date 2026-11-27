/**
 * Request-time memoisation (TECH_PLAN 4.3): a module-level LRU keyed by the active run id plus
 * scope, period, benchmark, and function. A rebuild changes the active run id, so stale entries
 * are never served; they age out. Promises are cached so concurrent identical requests share
 * one computation; a rejected promise is evicted.
 */
export class Lru<V> {
  private readonly map = new Map<string, V>();

  constructor(private readonly max: number) {}

  get(key: string): V | undefined {
    const value = this.map.get(key);
    if (value !== undefined) {
      this.map.delete(key);
      this.map.set(key, value);
    }
    return value;
  }

  set(key: string, value: V): void {
    this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next().value as string;
      this.map.delete(oldest);
    }
  }

  delete(key: string): void {
    this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }

  get size(): number {
    return this.map.size;
  }
}

/** Page results: 100 entries, as the plan sets. */
export const resultCache = new Lru<Promise<unknown>>(100);
/** Per-run loaded data (daily series, position activity, benchmark closes) shared by pages. */
export const dataCache = new Lru<Promise<unknown>>(60);

export function memo<T>(cache: Lru<Promise<unknown>>, key: string, compute: () => Promise<T>): Promise<T> {
  const hit = cache.get(key);
  if (hit) return hit as Promise<T>;
  const promise = compute();
  cache.set(key, promise);
  promise.catch(() => cache.delete(key));
  return promise;
}

export function clearAnalyticsCaches(): void {
  resultCache.clear();
  dataCache.clear();
}
