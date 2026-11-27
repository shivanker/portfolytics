/**
 * The look-through seam (TECH_PLAN 6.3). Allocation is Σ value × weight(bucket) through one
 * interface, so v2 can add a FundExposure source (instrument, dimension, bucket, weight, asOf)
 * that falls back to the whole-instrument source without touching the aggregators.
 */
import type { Dimension, LocalDate } from "@/lib/analytics/types";

export type Exposure = { bucket: string; weight: number }; // weights sum to 1

export interface ExposureSource {
  /** null = not available from this source. */
  exposures(instrumentId: string, dimension: Dimension, asOf: LocalDate): Exposure[] | null;
}

/** Resolves an instrument's whole-instrument bucket in a dimension (its resolved label). */
export type BucketResolver = (instrumentId: string, dimension: Dimension) => string | null;

/**
 * v1: every instrument sits wholly in its resolved bucket ([{ bucket, weight: 1 }]). The plan
 * names this `wholeInstrumentExposure`; it needs the request's resolved classifications, so it
 * is built per request from a resolver.
 */
export function wholeInstrumentExposure(resolve: BucketResolver): ExposureSource {
  return {
    exposures(instrumentId, dimension) {
      const bucket = resolve(instrumentId, dimension);
      return bucket === null ? null : [{ bucket, weight: 1 }];
    }
  };
}

/** Tries each source in order; the first non-null answer wins. */
export function chainExposureSources(...sources: ExposureSource[]): ExposureSource {
  return {
    exposures(instrumentId, dimension, asOf) {
      for (const source of sources) {
        const result = source.exposures(instrumentId, dimension, asOf);
        if (result !== null) return result;
      }
      return null;
    }
  };
}
