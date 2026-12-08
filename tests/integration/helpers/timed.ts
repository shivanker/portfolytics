/**
 * Options for a test that holds work to a wall-clock bound. On a busy machine such a test can
 * miss its bound with nothing wrong, so it gets one more attempt; a retry that was needed is
 * reported at the end of the run (`tests/shards/retry-reporter.ts`). Tests of what the code
 * does, races included, are never retried: a second attempt would hide an intermittent fault.
 */
export const TIMED = { retry: 1 } as const;
