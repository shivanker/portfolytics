/**
 * Feature flags of the listing review (WP28, WP29). Model-suggested listings (WP29) are off in
 * WP28; WP29 turns this on when market data is enabled and an Anthropic API key is configured.
 */

/** Whether the review may ask for model-suggested listings. WP28: never. */
export function listingSuggestionsEnabled(): boolean {
  // INTEGRATOR: WP29 (package D) replaces this body with
  // `env.MARKET_DATA_ENABLED && Boolean(env.ANTHROPIC_API_KEY)`.
  return false;
}
