/**
 * Feature flags of the listing review (WP28, WP29).
 */
import { env } from "@/lib/env";

/** Whether the review may ask for model-suggested listings: market data on and an Anthropic API key configured. */
export function listingSuggestionsEnabled(): boolean {
  return env.MARKET_DATA_ENABLED === true && Boolean(env.ANTHROPIC_API_KEY);
}
