/**
 * Instrument tokens (review finding 12): a URL or route parameter names an instrument by the
 * user's own instrument token, never by its catalogue id. A catalogue id resolves to a name
 * through the shared catalogue, so a request path in the hosting platform's access log would say
 * that this client holds that instrument. The token is the user's instrument blind index: stable
 * for one user, unrelated across users, and meaningless without the user's key.
 *
 * Pages and services put `instrumentToken(vault, id)` in links; routes and pages turn a token back
 * into the catalogue id with `resolveInstrumentToken`, in the request, from the user's own rows.
 */
import type { VaultContext } from "@/lib/vault/context";
import { instrumentIndex } from "@/lib/vault/indexes";
import { instrumentIdForClassificationIndex } from "@/lib/vault/repos/classifications";
import { instrumentIdForIndex } from "@/lib/vault/repos/transactions";
import type { Db } from "@/lib/vault/rows";

/** A blind index: 16 bytes, base64url without padding. */
export const INSTRUMENT_TOKEN_PATTERN = /^[A-Za-z0-9_-]{22}$/;

/** The user's token for an instrument. */
export function instrumentToken(vault: VaultContext, instrumentId: string): string {
  return instrumentIndex(vault, instrumentId);
}

/**
 * The catalogue id behind one of the user's tokens: from a transaction of the user's in that
 * instrument, else from the user's classification override for it. Null for anything else
 * (malformed, another user's token, an instrument the user has no row in), which callers answer
 * exactly as they answered an unknown instrument id.
 */
export async function resolveInstrumentToken(db: Db, vault: VaultContext, token: string): Promise<string | null> {
  if (typeof token !== "string" || !INSTRUMENT_TOKEN_PATTERN.test(token)) return null;
  return (await instrumentIdForIndex(db, vault, token)) ?? (await instrumentIdForClassificationIndex(db, vault, token));
}
