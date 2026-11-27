import { noStoreJson } from "@/lib/api/response";
import { prisma } from "@/lib/prisma";

export async function GET() {
  await prisma.$queryRaw`select 1`;
  return noStoreJson({ ok: true, service: "portfolytics" });
}
