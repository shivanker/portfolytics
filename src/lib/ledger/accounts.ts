import type { Account, Prisma, PrismaClient } from "@prisma/client";
import { AccountType } from "@prisma/client";
import type { CanonicalAccount } from "@/lib/ledger/types";

type DbClient = PrismaClient | Prisma.TransactionClient;

export async function resolveAccount(
  prisma: DbClient,
  userId: string,
  account: CanonicalAccount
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
      isActive: true
    },
    create: {
      userId,
      institutionId: institution.id,
      name: account.name,
      accountType: account.accountType ?? AccountType.OTHER,
      currency: account.currency,
      durableKey,
      externalId: account.externalId,
      brokerAccountRef: account.brokerAccountRef
    }
  });
}
