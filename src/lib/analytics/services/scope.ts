/**
 * Account scope and visibility rules (TECH_PLAN 7.1, BUILD_NOTES ruling 1).
 *
 * - Scope is always intersected with the authenticated user's own accounts.
 * - An explicit selection that leaves no valid account is the empty-scope state; it never
 *   widens to all accounts. Unknown or foreign ids are dropped silently in page queries.
 * - Routes answer 404 for another tenant's account or instrument ids.
 */
import type { AccountType, ConnectionMethod, ConnectionStatus, PrismaClient } from "@prisma/client";
import { LABELS } from "@/lib/analytics/classification/taxonomy";
import { toLocalDate } from "@/lib/analytics/dates";
import type { AccountScopeInput, LocalDate, ResolvedQuery } from "@/lib/analytics/types";

export type AccountInfo = {
  id: string;
  name: string;
  wrapper: AccountType;
  broker: { slug: string; name: string };
  currency: string | null;
  archived: boolean;
  createdAt: Date;
  connection: { id: string; method: ConnectionMethod; status: ConnectionStatus; lastSyncedAt: Date | null } | null;
  firstActivity: LocalDate | null;
};

export function notFound(message = "Not found"): Error {
  return Object.assign(new Error(message), { status: 404 });
}

export type RawAccounts = {
  accounts: Array<{
    id: string;
    name: string;
    accountType: AccountType;
    currency: string | null;
    isActive: boolean;
    createdAt: Date;
    institution: { slug: string; name: string };
    connection: AccountInfo["connection"];
  }>;
  firstInstants: Map<string, Date | null>;
};

/** The user's accounts and each one's first transaction instant (one round trip each, in parallel). */
export async function loadRawAccounts(prisma: PrismaClient, userId: string): Promise<RawAccounts> {
  const [accounts, firsts] = await Promise.all([
    prisma.account.findMany({
      where: { userId },
      select: {
        id: true,
        name: true,
        accountType: true,
        currency: true,
        isActive: true,
        createdAt: true,
        institution: { select: { slug: true, name: true } },
        connection: { select: { id: true, method: true, status: true, lastSyncedAt: true } }
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }]
    }),
    prisma.transaction.groupBy({ by: ["accountId"], where: { userId }, _min: { tradeDate: true } })
  ]);
  return { accounts, firstInstants: new Map(firsts.map((f) => [f.accountId, f._min.tradeDate])) };
}

/** Assigns each account's first transaction to a calendar day in `timeZone`. */
export function toAccountInfos(raw: RawAccounts, timeZone: string): AccountInfo[] {
  return raw.accounts.map((a) => {
    const first = raw.firstInstants.get(a.id);
    return {
      id: a.id,
      name: a.name,
      wrapper: a.accountType,
      broker: { slug: a.institution.slug, name: a.institution.name },
      currency: a.currency,
      archived: !a.isActive,
      createdAt: a.createdAt,
      connection: a.connection,
      firstActivity: first ? toLocalDate(first, timeZone) : null
    };
  });
}

export async function loadUserAccounts(prisma: PrismaClient, userId: string, timeZone: string): Promise<AccountInfo[]> {
  return toAccountInfos(await loadRawAccounts(prisma, userId), timeZone);
}

export function resolveScope(
  accounts: AccountInfo[],
  input: AccountScopeInput | undefined
): { accountIds: string[]; scope: ResolvedQuery["scope"]; scopeLabel: string } {
  const sorted = (list: AccountInfo[]) => list.map((a) => a.id).sort();
  if (input === undefined || input === "all") {
    return { accountIds: sorted(accounts), scope: { kind: "all", value: null, empty: false }, scopeLabel: "All accounts" };
  }
  if ("accountIds" in input) {
    const wanted = new Set(input.accountIds);
    const matched = accounts.filter((a) => wanted.has(a.id));
    const label = matched.length === 0 ? "No matching accounts" : matched.length === 1 ? matched[0].name : `${matched.length} accounts`;
    return { accountIds: sorted(matched), scope: { kind: "accounts", value: null, empty: matched.length === 0 }, scopeLabel: label };
  }
  if ("wrapper" in input) {
    const matched = accounts.filter((a) => a.wrapper === input.wrapper);
    return {
      accountIds: sorted(matched),
      scope: { kind: "wrapper", value: input.wrapper, empty: matched.length === 0 },
      scopeLabel: `${LABELS.wrapper[input.wrapper] ?? input.wrapper} accounts`
    };
  }
  const matched = accounts.filter((a) => a.broker.slug === input.broker);
  return {
    accountIds: sorted(matched),
    scope: { kind: "broker", value: input.broker, empty: matched.length === 0 },
    scopeLabel: matched[0]?.broker.name ?? input.broker
  };
}

/** Throws 404 unless the account belongs to the user. */
export async function assertOwnAccount(prisma: PrismaClient, userId: string, accountId: string): Promise<void> {
  const found = await prisma.account.findFirst({ where: { id: accountId, userId }, select: { id: true } });
  if (!found) throw notFound("Account not found");
}

/** An instrument is visible to a user who has transactions or valuation rows for it. */
export async function isInstrumentVisible(prisma: PrismaClient, userId: string, instrumentId: string): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(instrumentId)) return false;
  const tx = await prisma.transaction.findFirst({ where: { userId, instrumentId }, select: { id: true } });
  if (tx) return true;
  const day = await prisma.positionDay.findFirst({ where: { userId, instrumentId }, select: { runId: true } });
  return day !== null;
}

export async function assertVisibleInstrument(prisma: PrismaClient, userId: string, instrumentId: string): Promise<void> {
  if (!(await isInstrumentVisible(prisma, userId, instrumentId))) throw notFound("Instrument not found");
}
