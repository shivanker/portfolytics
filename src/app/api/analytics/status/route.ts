import { jsonError, noStoreJson } from "@/lib/api/response";
import { getValuationStatus } from "@/lib/analytics/services";
import { requireApiVault } from "@/lib/security/auth";

/** The valuation state for the "Updating…" poll; no financial data. */
export async function GET() {
  try {
    const vault = await requireApiVault();
    return noStoreJson(await getValuationStatus(vault));
  } catch (error) {
    return jsonError(error);
  }
}
