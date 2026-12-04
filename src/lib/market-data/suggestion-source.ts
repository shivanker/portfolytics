/**
 * Where model-suggested listings come from (WP29), as resolution and the suggest route see it. The
 * source is built from the shared catalogue only (`src/lib/market-data/suggestions.ts`, WP29): it
 * reads one instrument's catalogue facts, never a user's rows, and asks the model at most once per
 * call. A suggestion is only ever a candidate: resolution evaluates it against the resolving
 * user's trades like any other, and never takes it unverified or as the instrument's own listing
 * (`chooseCandidate`).
 */
import type { TimeBudget } from "@/lib/market-data/budget";

export type SuggestedListing = { symbol: string; exchange: string | null; quoteCurrency: string | null; confidence: "high" | "medium" | "low" };
export type SuggestionAnswer =
  | { kind: "suggested"; listings: SuggestedListing[]; cached: boolean }
  | { kind: "none"; cached: boolean } // no answer, or refused
  | { kind: "unavailable"; reason: "disabled" | "daily_limit" | "rate_limited" | "error" | "no_time" };
export interface SuggestionSource {
  /** One instrument, from the shared catalogue only; at most one model request; never throws for a provider failure. */
  suggest(instrumentId: string, budget: TimeBudget | undefined): Promise<SuggestionAnswer>;
}
