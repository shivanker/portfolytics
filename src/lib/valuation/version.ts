/**
 * Valuation engine semantics version. It is an input to the valuation inputs hash, so bumping
 * it makes every user's next scheduler tick rebuild. Bump it whenever a change to the engine,
 * the price resolver, the fallback chain, or the FX resolver changes any persisted figure.
 */
// 4: a shared link counts as a market price only when the user's own trades pass the
//    cross-check (review finding 4).
export const VALUATION_ENGINE_VERSION = 4;
