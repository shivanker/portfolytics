/**
 * A user's own listing choices in their valuation (docs/PLAN.md "WP28"; docs/ARCHITECTURE.md
 * "Listing Choices"). A choice replaces the shared `InstrumentMarketLink` for this user only, in
 * this user's request: the shared link is never written. Pure: the caller reads the choices
 * through the ledger loader and the chosen listings from the shared catalogue.
 */
import type { VaultListingChoice } from "@/lib/vault/repos/listing-choices";
import type { ValuationLink } from "@/lib/valuation/inputs";

/** A stored listing a choice names, as the valuation reads it. */
export type ChosenListing = {
  marketSymbolId: string;
  symbol: string;
  quoteCurrency: string | null;
  exchangeTimezone: string | null;
  /** The provider stated the quote currency (`listingCurrencyOrigin` "provider"; WP31's quote rule). */
  quoteCurrencyFromProvider?: boolean;
};

/** The key of a chosen listing in the `listings` map `applyListingChoices` takes. */
export function chosenListingKey(provider: string, symbol: string): string {
  return `${provider}:${symbol}`;
}

/**
 * Replaces each chosen instrument's link in `links` (only instruments in `instrumentIds`, the
 * instruments of the user's ledger; a choice of an instrument the ledger no longer holds is kept
 * in storage and ignored here). Key of `listings`: `${provider}:${symbol}`.
 *
 * - A listing that is stored: `MANUAL` on it, with origin `USER_LISTING`. The user's own price
 *   check still runs (`applyUserPriceChecks`) but never stops the listing from pricing it.
 * - A listing that is not stored: `UNRESOLVED` with origin `USER_LISTING` and the chosen symbol
 *   (for the issue text), so the position is valued from ledger prices with an issue.
 * - No market price: `NO_MARKET_DATA` with origin `USER_NO_MARKET_DATA`.
 *
 * Returns the exchange time zone of each chosen stored listing, by listing id, for the price
 * check.
 */
export function applyListingChoices(
  links: Map<string, ValuationLink>,
  choices: ReadonlyArray<Pick<VaultListingChoice, "instrumentId" | "choice">>,
  listings: ReadonlyMap<string, ChosenListing>,
  instrumentIds: ReadonlySet<string>
): { exchangeTimeZones: Map<string, string | null> } {
  const exchangeTimeZones = new Map<string, string | null>();
  for (const { instrumentId, choice } of choices) {
    if (!instrumentIds.has(instrumentId)) continue;
    if (choice.kind === "NO_MARKET_DATA") {
      links.set(instrumentId, { marketSymbolId: null, status: "NO_MARKET_DATA", quoteCurrency: null, origin: "USER_NO_MARKET_DATA" });
      continue;
    }
    const listing = listings.get(chosenListingKey(choice.provider, choice.symbol));
    if (!listing) {
      links.set(instrumentId, { marketSymbolId: null, status: "UNRESOLVED", quoteCurrency: null, symbol: choice.symbol, origin: "USER_LISTING" });
      continue;
    }
    links.set(instrumentId, {
      marketSymbolId: listing.marketSymbolId,
      status: "MANUAL",
      quoteCurrency: listing.quoteCurrency,
      ...(listing.quoteCurrencyFromProvider !== undefined ? { quoteCurrencyFromProvider: listing.quoteCurrencyFromProvider } : {}),
      symbol: listing.symbol,
      origin: "USER_LISTING"
    });
    exchangeTimeZones.set(listing.marketSymbolId, listing.exchangeTimezone);
  }
  return { exchangeTimeZones };
}
