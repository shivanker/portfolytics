import { jsonError, noStoreJson } from "@/lib/api/response";
import { requireApiUser } from "@/lib/security/auth";

export async function GET() {
  try {
    const user = await requireApiUser();
    return noStoreJson({
      id: user.id,
      email: user.email,
      baseCurrency: user.baseCurrency,
      role: user.role
    });
  } catch (error) {
    return jsonError(error);
  }
}
