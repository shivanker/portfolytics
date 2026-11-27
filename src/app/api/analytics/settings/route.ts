import { jsonError, noStoreJson } from "@/lib/api/response";
import { analyticsSettingsSchema, getAnalyticsSettings, updateAnalyticsSettings } from "@/lib/analytics/services/mutations";
import { readJsonBody } from "@/lib/analytics/services/route-helpers";
import { prisma } from "@/lib/prisma";
import { requireApiUser } from "@/lib/security/auth";

export async function GET() {
  try {
    const user = await requireApiUser();
    return noStoreJson(await getAnalyticsSettings(prisma, user.id));
  } catch (error) {
    return jsonError(error);
  }
}

/** `{ defaultBenchmark?, concentrationThreshold?, timeZone? }`; a zone change triggers a rebuild via the inputs hash. */
export async function PUT(request: Request) {
  try {
    const user = await requireApiUser();
    const input = await readJsonBody(request, analyticsSettingsSchema);
    return noStoreJson(await updateAnalyticsSettings(prisma, user.id, input));
  } catch (error) {
    return jsonError(error);
  }
}
