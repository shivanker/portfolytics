import { jsonError, noStoreJson } from "@/lib/api/response";
import { getValuationStatus } from "@/lib/analytics/services";
import { requireApiUser } from "@/lib/security/auth";

/** The valuation state for the "Updating…" poll; no financial data. */
export async function GET() {
  try {
    const user = await requireApiUser();
    return noStoreJson(await getValuationStatus(user.id));
  } catch (error) {
    return jsonError(error);
  }
}
