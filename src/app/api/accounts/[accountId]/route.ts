import { z } from "zod";
import { jsonError, noStoreJson } from "@/lib/api/response";
import { readTextBody, requireJsonContentType } from "@/lib/api/request-body";
import { ACCOUNT_TYPES } from "@/lib/analytics/types";
import { prisma } from "@/lib/prisma";
import { requireApiUser } from "@/lib/security/auth";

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
    const user = await requireApiUser();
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
    const { count } = await prisma.account.updateMany({
      where: { id: accountId, userId: user.id },
      data: { accountType: parsed.data.accountType }
    });
    if (count === 0) throw statusError("Account not found", 404);

    return noStoreJson({ account: { id: accountId, accountType: parsed.data.accountType } });
  } catch (error) {
    return jsonError(error, "Could not update the account. Please try again.");
  }
}
