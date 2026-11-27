import { z } from "zod";
import { jsonError, noStoreJson } from "@/lib/api/response";
import { createSnapTradePortalLink } from "@/lib/snaptrade/byok";
import { requireApiUser } from "@/lib/security/auth";

const schema = z.object({
  broker: z.string().optional()
});

export async function POST(request: Request) {
  try {
    const user = await requireApiUser();
    const body = schema.parse(await request.json().catch(() => ({})));
    const portal = await createSnapTradePortalLink({ userId: user.id, broker: body.broker });
    return noStoreJson(portal);
  } catch (error) {
    return jsonError(error);
  }
}
