/**
 * Valuation engine semantics version. It is an input to the valuation inputs hash, so bumping
 * it makes every user's next scheduler tick rebuild. Bump it whenever a change to the engine,
 * the price resolver, the fallback chain, or the FX resolver changes any persisted figure.
 */
// 4: a shared link counts as a market price only when the user's own trades pass the
//    cross-check (review finding 4).
// 5: a Trading 212 row's foreign quoted price takes part in the user's cross-check, and a link no
//    trade of the user's could check raises PRICE_NOT_CHECKED (review 2, remaining gap of finding 4).
// 6: transfers between the user's own accounts: the build records each applied link's legs, the
//    links it could not apply, and the suggested pairs (WP14); the snapshot summary is format 2.
// 7: a purchase that closes a short position is a realised result, not cost, and a closed or
//    short position carries no cost into a later holding.
// 8: an applied transfer of foreign money whose legs fall on different days stores the money's
//    daily value between them (`transit`), so the analytics hold it once at each day's rate.
// 9: a row that leaves a position closed or short (a negative adjustment through zero as much
//    as a sale) clears its cost pool at that row, so no cost carries into a later holding.
// 10: each applied transfer stores the exact digest of both legs it was applied to (snapshot
//    format 3), so the review can say a link is applied only when the figures apply it to the
//    rows as they are now; older builds are rebuilt.
// 11: a user's own listing choice replaces the shared link for that user (a chosen listing, or
//    no market price), with its issue reasons; the fingerprint reads the choices (WP28).
// 12: live prices (WP31): on the valuation date a listing's live quote can price a position
//    (`MARKET_LIVE`) and live euro rates can convert, and the snapshot summary is format 4 with the
//    live quotes and rates the build used; the fingerprint reads the quote and live-rate tables.
// 13: rows that share an instant replay in one order (`compareLedgerOrder`: the type's rank within
//    a day, then the import identity), not in the order they were inserted, so a date-only day's
//    purchases come before its sales (docs/simplification/IMPLEMENTATION.md section 1.8).
export const VALUATION_ENGINE_VERSION = 13;
