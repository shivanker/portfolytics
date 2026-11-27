/**
 * Valuation engine semantics version. It is an input to the valuation inputs hash, so bumping
 * it makes every user's next scheduler tick rebuild. Bump it whenever a change to the engine,
 * the price resolver, the fallback chain, or the FX resolver changes any persisted figure.
 */
export const VALUATION_ENGINE_VERSION = 3;
