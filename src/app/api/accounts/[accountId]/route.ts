import { z } from "zod";
import { jsonError, noStoreJson } from "@/lib/api/response";
import { readTextBody, requireJsonContentType } from "@/lib/api/request-body";
import { ACCOUNT_TYPES } from "@/lib/analytics/types";
import { prisma } from "@/lib/prisma";
import { requireApiVault } from "@/lib/security/auth";
import { refuseMovedWrite } from "@/lib/security/move-lock";
import { setAccountType } from "@/lib/vault/repos/accounts";

const MAX_BODY_BYTES = 4096;

const bodySchema = z.object({ accountType: z.enum(ACCOUNT_TYPES) }).strict();

function statusError(message: string, status: number) {
  return Object.assign(new Error(message), { status });
}

/**
 * PATCH /api/accounts/[accountId] (TECH_PLAN 7.4): sets the account's wrapper label
 * (`accountType`). Account metadata only: no ledger row is read or written. Scoped to the
 * signed-in user's own accounts; any other id is a 404, so ids cannot be probed. The
 * valuation inputs hash includes `accountType`, so the next scheduled valuation check
 * rebuilds with the new wrapper.
 */
export async function PATCH(request: Request, { params }: { params: Promise<{ accountId: string }> }) {
  try {
    const vault = await requireApiVault();
    refuseMovedWrite(vault);
    requireJsonContentType(request);
    const text = await readTextBody(request, MAX_BODY_BYTES);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw statusError("Request body must be valid JSON", 400);
    }
    const parsed = bodySchema.safeParse(json);
    if (!parsed.success) throw statusError(`Body must be { "accountType": one of ${ACCOUNT_TYPES.join(", ")} }`, 400);

    const { accountId } = await params;
    if (!(await setAccountType(prisma, vault, accountId, parsed.data.accountType))) throw statusError("Account not found", 404);

    return noStoreJson({ account: { id: accountId, accountType: parsed.data.accountType } });
  } catch (error) {
    return jsonError(error, "Could not update the account. Please try again.");
  }
}
