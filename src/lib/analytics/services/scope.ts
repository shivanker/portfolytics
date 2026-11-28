/**
 * Account scope and visibility rules (TECH_PLAN 7.1, BUILD_NOTES ruling 1).
 *
 * - Scope is always intersected with the authenticated user's own accounts.
 * - An explicit selection that leaves no valid account is the empty-scope state; it never
 *   widens to all accounts. Unknown or foreign ids are dropped silently in page queries.
 * - Routes answer 404 for another tenant's account or instrument ids.
 */
import type { AccountType, PrismaClient } from "@prisma/client";
import { LABELS } from "@/lib/analytics/classification/taxonomy";
import { toLocalDate } from "@/lib/analytics/dates";
import { hasInstrumentTransactions, loadAccounts, loadFirstTradeDates, ownsAccount } from "@/lib/ledger/loader";
import { snapshotHasInstrument } from "@/lib/valuation/snapshot-store";
import type { AccountScopeInput, LocalDate, ResolvedQuery } from "@/lib/analytics/types";
import type { VaultContext } from "@/lib/vault/context";

export type AccountInfo = {
  id: string;
  name: string;
  wrapper: AccountType;
  broker: { slug: string; name: string };
  currency: string | null;
  archived: boolean;
  createdAt: Date;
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
  }>;
  firstInstants: Map<string, Date | null>;
};

/** The user's accounts and each one's first transaction instant (one round trip each, in parallel). */
export async function loadRawAccounts(prisma: PrismaClient, vault: VaultContext): Promise<RawAccounts> {
  const [accounts, firstInstants] = await Promise.all([loadAccounts(prisma, vault), loadFirstTradeDates(prisma, vault)]);
  return { accounts, firstInstants };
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
      firstActivity: first ? toLocalDate(first, timeZone) : null
    };
  });
}

export async function loadUserAccounts(prisma: PrismaClient, vault: VaultContext, timeZone: string): Promise<AccountInfo[]> {
  return toAccountInfos(await loadRawAccounts(prisma, vault), timeZone);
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
export async function assertOwnAccount(prisma: PrismaClient, vault: VaultContext, accountId: string): Promise<void> {
  if (!(await ownsAccount(prisma, vault, accountId))) throw notFound("Account not found");
}

/** An instrument is visible to a user who has transactions or valuation rows for it. */
export async function isInstrumentVisible(prisma: PrismaClient, vault: VaultContext, instrumentId: string): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(instrumentId)) return false;
  if (await hasInstrumentTransactions(prisma, vault, instrumentId)) return true;
  return snapshotHasInstrument(prisma, vault.userId, instrumentId);
}

export async function assertVisibleInstrument(prisma: PrismaClient, vault: VaultContext, instrumentId: string): Promise<void> {
  if (!(await isInstrumentVisible(prisma, vault, instrumentId))) throw notFound("Instrument not found");
}
