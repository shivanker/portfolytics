/**
 * The shared Prisma client. Outside development, Prisma's own error logging is routed through
 * the redacting logger: the error still reaches the caller, but Prisma's message (which can
 * embed query values) is never printed (docs/PRIVACY_MODEL.md "Rules for code" 5).
 */
import { PrismaClient } from "@prisma/client";
import { log } from "@/lib/log";

function createClient(): PrismaClient {
  if (process.env.NODE_ENV === "development") return new PrismaClient({ log: ["error", "warn"] });
  const client = new PrismaClient({ log: [{ emit: "event", level: "error" }] });
  client.$on("error", () => log.error("db.client_error"));
  return client;
}

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };

export const prisma = globalForPrisma.prisma ?? createClient();

if (process.env.NODE_ENV !== "production") {
  globalForPrisma.prisma = prisma;
}
