/**
 * Per-request memoisation. Each analytics context (one service call) carries its own map, so
 * loaded data is shared by the sections of one page and never outlives the request. There is
 * no cross-request cache: decrypted data must not stay in module state (docs/PRIVACY_MODEL.md,
 * "Rules for code" 2). A rejected promise is evicted so a retry in the same request can run.
 */
export type MemoScope = { memo: Map<string, Promise<unknown>> };

export function memo<T>(scope: MemoScope, key: string, compute: () => Promise<T>): Promise<T> {
  const hit = scope.memo.get(key);
  if (hit) return hit as Promise<T>;
  const promise = compute();
  scope.memo.set(key, promise);
  promise.catch(() => scope.memo.delete(key));
  return promise;
}
