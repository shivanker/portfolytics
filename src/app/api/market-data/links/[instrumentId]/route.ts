import { UserRole } from "@prisma/client";
import { z } from "zod";
import { readTextBody, requireJsonContentType } from "@/lib/api/request-body";
import { jsonError, noStoreJson } from "@/lib/api/response";
import { env } from "@/lib/env";
import { loadUserInstrumentFacts } from "@/lib/ledger/instrument-facts";
import { INTERACTIVE_HTTP_POLICY } from "@/lib/market-data/http";
import { MarketLinkError, setManualMarketLink, YAHOO_SYMBOL_PATTERN } from "@/lib/market-data/links";
import { createDefaultMarketDataProviders } from "@/lib/market-data/providers";
import { prisma } from "@/lib/prisma";
import { requireApiUser, requireApiVault } from "@/lib/security/auth";

const MAX_BODY_BYTES = 4_096;

const bodySchema = z.union([
  z
    .object({
      symbol: z.string().trim().regex(YAHOO_SYMBOL_PATTERN, "Not a valid provider symbol"),
      force: z.boolean().optional(),
      note: z.string().max(500).optional()
    })
    .strict(),
  z.object({ noMarketData: z.literal(true), note: z.string().max(500).optional() }).strict()
]);

function badRequest(message: string) {
  return Object.assign(new Error(message), { status: 400 });
}

/**
 * Sets an instrument's market link (ADMIN only): `{ symbol, force? }` links a provider symbol
 * after the trade-price cross-check against the admin's own trades in the instrument (a
 * failing check is refused unless forced), and `{ noMarketData: true }` stops price lookups so
 * valuation uses fallback prices. No other user's ledger is read.
 */
export async function PUT(request: Request, { params }: { params: Promise<{ instrumentId: string }> }) {
  try {
    const user = await requireApiUser();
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
    const { instrumentId } = await params;
    const { note, ...input } = parsed.data;
    const providers = "symbol" in input ? createDefaultMarketDataProviders(env, { policy: INTERACTIVE_HTTP_POLICY }) : undefined;
    const facts = "symbol" in input ? { facts: (await loadUserInstrumentFacts(prisma, await requireApiVault())).get(instrumentId) } : {};
    const result = await setManualMarketLink({ prisma, providers, actor: user, instrumentId, input, note, ...facts });
    return noStoreJson(result);
  } catch (error) {
    if (error instanceof MarketLinkError && (error.priceCheck || error.candidate)) {
      return noStoreJson({ error: error.message, priceCheck: error.priceCheck, candidate: error.candidate }, { status: error.status });
    }
    return jsonError(error);
  }
}
