import { jsonError, noStoreJson } from "@/lib/api/response";
import { classificationOverrideSchema } from "@/lib/analytics/classification/taxonomy";
import { clearClassificationOverride, setClassificationOverride } from "@/lib/analytics/services/mutations";
import { readJsonBody } from "@/lib/analytics/services/route-helpers";
import { resolveInstrumentToken } from "@/lib/ledger/instrument-token";
import { prisma } from "@/lib/prisma";
import { requireApiVault } from "@/lib/security/auth";
import { refuseMovedWrite } from "@/lib/security/move-lock";
import type { VaultContext } from "@/lib/vault/context";

type Params = { params: Promise<{ instrumentToken: string }> };

/**
 * The instrument is named by the user's instrument token (review finding 12), resolved here from
 * the user's own rows. A token that names nothing of the user's gets the same 404 as an
 * instrument the user never held.
 */
async function instrumentOf(vault: VaultContext, params: Params["params"]): Promise<string> {
  const { instrumentToken } = await params;
  const instrumentId = await resolveInstrumentToken(prisma, vault, instrumentToken);
  if (!instrumentId) throw Object.assign(new Error("Instrument not found"), { status: 404 });
  return instrumentId;
}

/** Upserts the user's classification override; 404 for an instrument the user never held. */
export async function PUT(request: Request, { params }: Params) {
  try {
    const vault = await requireApiVault();
    refuseMovedWrite(vault);
    const instrumentId = await instrumentOf(vault, params);
    const input = await readJsonBody(request, classificationOverrideSchema);
    return noStoreJson(await setClassificationOverride(prisma, vault, instrumentId, input));
  } catch (error) {
    return jsonError(error);
  }
}

/** Clears the override ("Use supplied classification"). */
export async function DELETE(_request: Request, { params }: Params) {
  try {
    const vault = await requireApiVault();
    refuseMovedWrite(vault);
    const instrumentId = await instrumentOf(vault, params);
    return noStoreJson(await clearClassificationOverride(prisma, vault, instrumentId));
  } catch (error) {
    return jsonError(error);
  }
}
