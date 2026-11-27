/**
 * BullMQ job IDs. Pure functions: importable by the worker, the scheduler, and
 * request-scoped queue clients in API routes. IDs never contain ":" (BullMQ reserves it).
 */
export const schedulingIntervalMs = 15 * 60 * 1_000;

/** The scheduler-tick job for one entity, deduplicated per 15-minute bucket. */
export function scheduledJobId(
  kind: "sync" | "reconciliation" | "valuation",
  entityId: string,
  scheduledAt: number,
) {
  const bucket = Math.floor(scheduledAt / schedulingIntervalMs);
  return `${kind}-${entityId}-${bucket}`;
}

/** Valuation builds triggered outside the tick, deduplicated per minute. */
export function valuationTriggerJobId(
  userId: string,
  trigger: "manual" | "post-sync" | "post-market-data",
  now: Date,
) {
  return `valuation-${userId}-${trigger}-${Math.floor(now.getTime() / 60_000)}`;
}

/**
 * UTC opening time of each daily market-data window: the morning refresh after the Asian
 * and US closes, the evening refresh after the US close, and the retention prune.
 */
export const marketDataWindowOpensUtc = {
  prune: { hour: 4, minute: 0 },
  am: { hour: 6, minute: 0 },
  pm: { hour: 22, minute: 15 },
} as const;

function utcDayStamp(now: Date) {
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, "0");
  const day = String(now.getUTCDate()).padStart(2, "0");
  return `${year}${month}${day}`;
}

/**
 * The once-a-day job ID for a market-data window, e.g. `marketdata-am-20261120`, or null
 * before that window opens on the current UTC day. Stable for the rest of the day, so every
 * 15-minute tick after the opening re-adds the same ID and BullMQ keeps one job (with
 * `removeOnComplete: { age: 3 days }`).
 */
export function marketDataWindowJobId(window: "am" | "pm" | "prune", now: Date): string | null {
  const opens = marketDataWindowOpensUtc[window];
  const minutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  if (minutes < opens.hour * 60 + opens.minute) return null;
  return `marketdata-${window}-${utcDayStamp(now)}`;
}

/** A refresh for instruments a valuation build found without a market link, one per hour. */
export function marketDataNewInstrumentsJobId(now: Date) {
  return `marketdata-new-${Math.floor(now.getTime() / 3_600_000)}`;
}
