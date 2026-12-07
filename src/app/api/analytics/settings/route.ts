import { jsonError, noStoreJson } from "@/lib/api/response";
import { analyticsSettingsSchema, getAnalyticsSettings, updateAnalyticsSettings } from "@/lib/analytics/services/mutations";
import { readJsonBody } from "@/lib/analytics/services/route-helpers";
import { prisma } from "@/lib/prisma";
import { requireApiVault } from "@/lib/security/auth";
import { refuseMovedWrite } from "@/lib/security/move-lock";

export async function GET() {
  try {
    const vault = await requireApiVault();
    return noStoreJson(await getAnalyticsSettings(prisma, vault.userId));
  } catch (error) {
    return jsonError(error);
  }
}

/** `{ defaultBenchmark?, concentrationThreshold?, timeZone? }`; a zone change triggers a rebuild via the inputs hash. */
export async function PUT(request: Request) {
  try {
    const vault = await requireApiVault();
    refuseMovedWrite(vault);
    const input = await readJsonBody(request, analyticsSettingsSchema);
    return noStoreJson(await updateAnalyticsSettings(prisma, vault.userId, input));
  } catch (error) {
    return jsonError(error);
  }
}
