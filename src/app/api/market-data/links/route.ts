import { UserRole } from "@prisma/client";
import { z } from "zod";
import { readTextBody, requireJsonContentType } from "@/lib/api/request-body";
import { jsonError, noStoreJson } from "@/lib/api/response";
import { env } from "@/lib/env";
import { loadUserInstrumentFacts } from "@/lib/ledger/instrument-facts";
import { INTERACTIVE_HTTP_POLICY } from "@/lib/market-data/http";
import { listMarketLinks, MarketLinkError, setManualMarketLink, YAHOO_SYMBOL_PATTERN } from "@/lib/market-data/links";
import { createDefaultMarketDataProviders } from "@/lib/market-data/providers";
import { prisma } from "@/lib/prisma";
import { requireApiUser, requireApiVault } from "@/lib/security/auth";
import { refuseMovedWrite } from "@/lib/security/move-lock";

/** Market-link status for every instrument (ADMIN only; links are global, not user data). */
export async function GET() {
  try {
    const user = await requireApiUser();
    if (user.role !== UserRole.ADMIN) {
      throw Object.assign(new Error("Only an admin can view market links"), { status: 403 });
    }
    return noStoreJson({ links: await listMarketLinks(prisma) });
  } catch (error) {
    return jsonError(error);
  }
}

const MAX_BODY_BYTES = 4_096;

/** The catalogue instrument travels in the body, never the path (review finding 12). */
const instrumentId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "Unknown instrument");

const bodySchema = z.union([
  z
    .object({
      instrumentId,
      symbol: z.string().trim().regex(YAHOO_SYMBOL_PATTERN, "Not a valid provider symbol"),
      force: z.boolean().optional(),
      /** The quote currency the admin states for a listing whose provider states none. */
      currency: z.string().trim().regex(/^[A-Za-z]{3}$/, "Not a currency code").optional(),
      note: z.string().max(500).optional()
    })
    .strict(),
  z.object({ instrumentId, noMarketData: z.literal(true), note: z.string().max(500).optional() }).strict()
]);

function badRequest(message: string) {
  return Object.assign(new Error(message), { status: 400 });
}

/**
 * Sets an instrument's market link (ADMIN only): `{ instrumentId, symbol, force?, currency? }`
 * links a provider symbol after the trade-price cross-check against the admin's own trades in the
 * instrument (a failing check is refused unless forced; a listing whose provider states no quote
 * currency needs the admin to state `currency`), and `{ instrumentId, noMarketData: true }`
 * stops price lookups so valuation uses fallback prices. No other user's ledger is read. The
 * instrument is named in the body: a catalogue id in a path would reach the platform's access log.
 */
export async function PUT(request: Request) {
  try {
    const user = await requireApiUser();
    refuseMovedWrite(user);
    if (user.role !== UserRole.ADMIN) {
      throw Object.assign(new Error("Only an admin can change market links"), { status: 403 });
    }
    requireJsonContentType(request);
    const text = await readTextBody(request, MAX_BODY_BYTES);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw badRequest("Request body must be JSON");
    }
    const parsed = bodySchema.safeParse(json);
    if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message ?? "Invalid request body");
    const { note, instrumentId: id, ...input } = parsed.data;
    const providers = "symbol" in input ? createDefaultMarketDataProviders(env, { policy: INTERACTIVE_HTTP_POLICY }) : undefined;
    const facts = "symbol" in input ? { facts: (await loadUserInstrumentFacts(prisma, await requireApiVault())).get(id) } : {};
    const result = await setManualMarketLink({ prisma, providers, actor: user, instrumentId: id, input, note, ...facts });
    return noStoreJson(result);
  } catch (error) {
    if (error instanceof MarketLinkError && (error.priceCheck || error.candidate)) {
      return noStoreJson({ error: error.message, priceCheck: error.priceCheck, candidate: error.candidate }, { status: error.status });
    }
    return jsonError(error);
  }
}
