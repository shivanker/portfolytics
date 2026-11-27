import { z } from "zod";
import { SnapTradeAuthMode } from "@prisma/client";
import { jsonError, noStoreJson } from "@/lib/api/response";
import { saveSnapTradeByokCredentials } from "@/lib/snaptrade/byok";
import { requireApiUser } from "@/lib/security/auth";

const schema = z.object({
  // Keep older clients compatible; the current form explicitly sends its mode.
  authMode: z.nativeEnum(SnapTradeAuthMode).default(SnapTradeAuthMode.COMMERCIAL),
  clientId: z.string().trim().min(3),
  consumerKey: z.string().trim().min(10)
});

export async function POST(request: Request) {
  try {
    const user = await requireApiUser();
    const body = schema.parse(await request.json());
    const result = await saveSnapTradeByokCredentials({ userId: user.id, ...body });
    return noStoreJson({
      ok: true,
      redirectURI: result.portal?.redirectURI,
      connection: {
        id: result.connection.id,
        status: result.connection.status,
        displayName: result.connection.displayName
      }
    });
  } catch (error) {
    if (error instanceof z.ZodError) {
      return noStoreJson({ error: "Choose a SnapTrade account type and enter a valid client ID and consumer key." }, { status: 400 });
    }
    return jsonError(error, "Could not verify SnapTrade credentials. Please try again.");
  }
}
