/**
 * Read-only look at what SnapTrade returns for a user's accounts. Nothing is stored and the
 * ledger is not touched, so it is safe to run before letting a new broker into the sync.
 *
 *   npx tsx --env-file=.env scripts/inspect-snaptrade.ts --user <email> \
 *     [--institution <slug-substring>] [--since YYYY-MM-DD] [--save-dir <dir>]
 *
 * Run on the host with DATABASE_URL and DIRECT_DATABASE_URL pointing at localhost; the
 * env file supplies the encryption key that unlocks the stored SnapTrade credentials.
 * --save-dir writes the raw response bodies there (keep it under the git-ignored exports/).
 */
import fs from "node:fs";
import path from "node:path";
import { D } from "@/lib/decimal";
import { settlesInAccountCurrency } from "@/lib/ledger/settlement";
import { prisma } from "@/lib/prisma";
import { loadSnapTradeAuth } from "@/lib/snaptrade/byok";
import {
  deriveSnapTradeAccountIdentity,
  mapSnapTradeActivity,
  mapSnapTradeBalances,
  mapSnapTradePositions,
  parseSnapTradeJson,
  snapTradeAccountsResponseSchema,
  snapTradeActivitiesPageSchema,
  snapTradeBalancesResponseSchema,
  snapTradePositionsResponseSchema,
  type SnapTradeActivity
} from "@/lib/snaptrade/mapping";
import { ACTIVITY_PAGE_LIMIT, MAX_ACTIVITY_PAGES_PER_ACCOUNT, buildSnapTradeFetcher } from "@/lib/snaptrade/sync";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

function bump(map: Map<string, number>, key: string) {
  map.set(key, (map.get(key) ?? 0) + 1);
}

function show(map: Map<string, number>): string {
  return [...map.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([key, count]) => `${key}=${count}`)
    .join(", ");
}

async function main() {
  const email = arg("user");
  if (!email) throw new Error("Usage: inspect-snaptrade.ts --user <email> [--institution <slug>] [--since YYYY-MM-DD]");
  const institutionFilter = arg("institution")?.toLowerCase();
  const since = arg("since");
  const saveDir = arg("save-dir");
  if (saveDir) fs.mkdirSync(saveDir, { recursive: true });
  const save = (name: string, body: string) => {
    if (saveDir) fs.writeFileSync(path.join(saveDir, name), body);
  };

  const user = await prisma.user.findUnique({ where: { email }, select: { id: true } });
  if (!user) throw new Error(`No user with email ${email}`);
  const { credentials, auth } = await loadSnapTradeAuth(user.id);
  const fetcher = buildSnapTradeFetcher(credentials, auth);

  const accountsResponse = await fetcher.listAccounts();
  save("accounts.json", accountsResponse.body);
  const accounts = snapTradeAccountsResponseSchema.parse(parseSnapTradeJson(accountsResponse.body));
  console.log(`SnapTrade returned ${accounts.length} account(s)`);

  for (const account of accounts) {
    const identity = deriveSnapTradeAccountIdentity(account);
    const durableKey = `${identity.institutionSlug}:${identity.candidates[0]}`;
    const known = await prisma.account.findFirst({
      where: {
        userId: user.id,
        durableKey: { in: identity.candidates.map((candidate) => `${identity.institutionSlug}:${candidate}`) }
      },
      select: { id: true }
    });
    console.log(`\n=== ${identity.canonical.name}`);
    console.log(
      `  key ${durableKey} | ${known ? "already in ledger" : "NEW to ledger"} | category ${identity.category} | ` +
        `type ${identity.canonical.accountType ?? "-"} | currency ${identity.canonical.currency ?? "-"}`
    );
    console.log(
      `  holdings usable: ${identity.holdingsEvidenceUsable} (as of ${identity.holdingsAsOf ?? "-"}) | ` +
        `transactions synced through ${identity.transactionsSyncedThrough ?? "-"} | ` +
        `cash converts to account currency: ${settlesInAccountCurrency({ institutionSlug: identity.institutionSlug })}`
    );
    if (institutionFilter && !identity.institutionSlug.includes(institutionFilter)) {
      console.log("  (skipped by --institution filter)");
      continue;
    }

    const activities: SnapTradeActivity[] = [];
    let total: number | undefined;
    for (let page = 0; page < MAX_ACTIVITY_PAGES_PER_ACCOUNT; page += 1) {
      const offset = page * ACTIVITY_PAGE_LIMIT;
      const response = await fetcher.listActivities(account.id, { startDate: since, offset, limit: ACTIVITY_PAGE_LIMIT });
      save(`activities-${account.id}-${offset}.json`, response.body);
      const parsed = snapTradeActivitiesPageSchema.parse(parseSnapTradeJson(response.body));
      activities.push(...parsed.data);
      total = parsed.pagination?.total ?? total;
      if (!parsed.data.length || (total !== undefined && activities.length >= total)) break;
    }

    const rawTypes = new Map<string, number>();
    const mappedTypes = new Map<string, number>();
    const unknownTypes = new Map<string, number>();
    const currencies = new Map<string, number>();
    const fxByCurrency = new Map<string, number>();
    const problems = new Map<string, number>();
    const fxSamples = new Map<string, string>();
    let first = "";
    let last = "";
    for (const activity of activities) {
      const mapped = mapSnapTradeActivity(activity, { ...identity.canonical, durableKey: identity.candidates[0] });
      bump(rawTypes, activity.type);
      bump(mappedTypes, mapped.type);
      if (mapped.type === "UNKNOWN") bump(unknownTypes, activity.type);
      bump(currencies, mapped.currency || "(none)");
      if (activity.fx_rate !== null && activity.fx_rate !== undefined) {
        bump(fxByCurrency, mapped.currency || "(none)");
        if (!fxSamples.has(mapped.currency)) fxSamples.set(mapped.currency, D(activity.fx_rate).toString());
      }
      if (mapped.amount === null) bump(problems, `no amount (${activity.type})`);
      if (!mapped.currency) bump(problems, `no currency (${activity.type})`);
      if (Number.isNaN(mapped.tradeDate.getTime())) bump(problems, `no date (${activity.type})`);
      if (activity.option_symbol) bump(problems, `option activity (${activity.type})`);
      const day = Number.isNaN(mapped.tradeDate.getTime()) ? "" : mapped.tradeDate.toISOString().slice(0, 10);
      if (day && (!first || day < first)) first = day;
      if (day && day > last) last = day;
    }
    console.log(`  activities: ${activities.length} (provider total ${total ?? "?"}), ${first || "-"} .. ${last || "-"}`);
    console.log(`    provider types: ${show(rawTypes) || "-"}`);
    console.log(`    ledger types:   ${show(mappedTypes) || "-"}`);
    console.log(`    UNMAPPED types (would move neither cash nor shares): ${show(unknownTypes) || "none"}`);
    console.log(`    currencies: ${show(currencies) || "-"}`);
    console.log(
      `    fx_rate present: ${show(fxByCurrency) || "never"}` +
        (fxSamples.size ? ` | samples ${[...fxSamples.entries()].map(([c, r]) => `${c}:${r}`).join(", ")}` : "")
    );
    console.log(`    would stage INVALID or need review: ${show(problems) || "none"}`);

    try {
      const response = await fetcher.listPositions(account.id);
      save(`positions-${account.id}.json`, response.body);
      const mapped = mapSnapTradePositions(snapTradePositionsResponseSchema.parse(parseSnapTradeJson(response.body)));
      const kinds = new Map<string, number>();
      for (const row of mapped.rows) bump(kinds, `${row.identity.assetType ?? "?"}/${row.currency ?? "?"}`);
      console.log(`  positions: ${mapped.rows.length} as of ${mapped.asOf.toISOString()} (${show(kinds) || "-"})`);
    } catch (error) {
      console.log(`  positions: FAILED - ${error instanceof Error ? error.message.slice(0, 300) : error}`);
    }

    try {
      const response = await fetcher.listBalances(account.id);
      save(`balances-${account.id}.json`, response.body);
      const balances = mapSnapTradeBalances(snapTradeBalancesResponseSchema.parse(parseSnapTradeJson(response.body)));
      console.log(`  cash: ${balances.map((balance) => `${balance.currency} ${balance.balance}`).join(", ") || "-"}`);
    } catch (error) {
      console.log(`  cash: FAILED - ${error instanceof Error ? error.message.slice(0, 300) : error}`);
    }
  }
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
