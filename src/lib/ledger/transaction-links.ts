/**
 * Links to the Transactions page. Pure, with no imports, so client components can use them:
 * `transaction-filter.ts`, which resolves the page's filters, reads the vault and never belongs
 * in the browser bundle (`client-imports.test.ts` holds that for every client component).
 */

/**
 * The link to the Transactions page filtered to one holding, by the user's instrument token (and one account
 * when the view is narrowed to it).
 */
export function transactionsHref(instrumentToken: string, accountId?: string | null, eventId?: string | null): string {
  const params = new URLSearchParams({ instrument: instrumentToken });
  if (accountId) params.set("accountId", accountId);
  if (eventId) params.set("event", eventId);
  return `/transactions?${params.toString()}`;
}

/** `href` (a /transactions link) with `event=<id>` added or replaced. */
export function withLedgerEvent(href: string, eventId: string): string {
  const [path, query = ""] = href.split("?");
  const params = new URLSearchParams(query);
  params.set("event", eventId);
  return `${path}?${params.toString()}`;
}
