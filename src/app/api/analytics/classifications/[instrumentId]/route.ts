import { jsonError, noStoreJson } from "@/lib/api/response";
import { classificationOverrideSchema } from "@/lib/analytics/classification/taxonomy";
import { clearClassificationOverride, setClassificationOverride } from "@/lib/analytics/services/mutations";
import { readJsonBody } from "@/lib/analytics/services/route-helpers";
import { prisma } from "@/lib/prisma";
import { requireApiUser } from "@/lib/security/auth";

type Params = { params: Promise<{ instrumentId: string }> };

/** Upserts the user's classification override; 404 for an instrument the user never held. */
export async function PUT(request: Request, { params }: Params) {
  try {
    const user = await requireApiUser();
    const { instrumentId } = await params;
    const input = await readJsonBody(request, classificationOverrideSchema);
    return noStoreJson(await setClassificationOverride(prisma, user.id, instrumentId, input));
  } catch (error) {
    return jsonError(error);
  }
}

/** Clears the override ("Use supplied classification"). */
export async function DELETE(_request: Request, { params }: Params) {
  try {
    const user = await requireApiUser();
    const { instrumentId } = await params;
    return noStoreJson(await clearClassificationOverride(prisma, user.id, instrumentId));
  } catch (error) {
    return jsonError(error);
  }
}
