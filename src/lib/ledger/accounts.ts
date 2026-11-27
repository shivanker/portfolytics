import type { Account, Prisma, PrismaClient } from "@prisma/client";
import { AccountType, ConnectionMethod } from "@prisma/client";
import type { CanonicalAccount } from "@/lib/ledger/types";

type DbClient = PrismaClient | Prisma.TransactionClient;

export async function resolveAccount(
  prisma: DbClient,
  userId: string,
  account: CanonicalAccount,
  connectionId?: string | null
): Promise<Account> {
  const institution = await prisma.institution.upsert({
    where: { slug: account.institutionSlug },
    update: {},
    create: {
      slug: account.institutionSlug,
      name: account.institutionSlug.replaceAll("_", " ")
    }
  });

  const durableKey = `${institution.slug}:${account.durableKey}`;

  return prisma.account.upsert({
    where: {
      userId_durableKey: {
        userId,
        durableKey
      }
    },
    update: {
      name: account.name,
      // A source that carries no account type (a correction file, a plain CSV) must not
      // reset the wrapper label an earlier import or the owner set.
      accountType: account.accountType,
      currency: account.currency,
      externalId: account.externalId,
      brokerAccountRef: account.brokerAccountRef,
      connectionId: connectionId ?? undefined,
      isActive: true
    },
    create: {
      userId,
      institutionId: institution.id,
      connectionId: connectionId ?? undefined,
      name: account.name,
      accountType: account.accountType ?? AccountType.OTHER,
      currency: account.currency,
      durableKey,
      externalId: account.externalId,
      brokerAccountRef: account.brokerAccountRef
    }
  });
}

export async function ensureManualConnection(prisma: DbClient, userId: string) {
  const institution = await prisma.institution.upsert({
    where: { slug: "manual" },
    update: {},
    create: { slug: "manual", name: "Manual" }
  });

  return prisma.brokerConnection.upsert({
    where: {
      userId_institutionId_method_externalId: {
        userId,
        institutionId: institution.id,
        method: ConnectionMethod.MANUAL,
        externalId: "manual"
      }
    },
    update: {},
    create: {
      userId,
      institutionId: institution.id,
      method: ConnectionMethod.MANUAL,
      displayName: "Manual imports",
      externalId: "manual"
    }
  });
}
