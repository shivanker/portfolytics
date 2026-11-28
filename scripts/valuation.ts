/**
 * Valuation operations (docs/analytics/TECH_PLAN.md section 9, WP2).
 *
 *   npx tsx scripts/valuation.ts rebuild --user <email> [--force]
 *   npx tsx scripts/valuation.ts status  --user <email>
 *   npx tsx scripts/valuation.ts explain --user <email> --instrument <symbol|id> --date YYYY-MM-DD [--account <id>]
 *   npx tsx scripts/valuation.ts verify  --user <email>
 *
 * `rebuild` runs one build (the same rebuild the import and Update-now routes run) and swaps it in. `status` shows the
 * active run, whether it is current, coverage on its last day, and its issues. `explain` prints
 * the price source chain for one instrument on one day, plus the stored rows for it. `verify`
 * recomputes in memory (writes nothing) and checks the daily identity, the last day against
 * `getLedgerHoldings()`, and the active run's rows against the recomputation.
 *
 * Valuation tables are derived caches; nothing here writes ledger rows. Run with
 * DATABASE_URL and DIRECT_DATABASE_URL pointing at the database to use.
 */
import type { LocalDate } from "@/lib/analytics/types";
import { fromDbDate, isLocalDate, toDbDate } from "@/lib/analytics/dates";
import { D, Decimal } from "@/lib/decimal";
import { getLedgerHoldings } from "@/lib/ledger/holdings";
import { prisma } from "@/lib/prisma";
import { checkClosingAgainstLedger, checkDailyIdentity } from "@/lib/valuation/checks";
import { buildPricing, computeValuation } from "@/lib/valuation/engine";
import { majorCurrency } from "@/lib/valuation/fx-resolver";
import { loadValuationInputs } from "@/lib/valuation/inputs";
import { getValuationState, rebuildValuation } from "@/lib/valuation/persist";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

const USAGE =
  "Usage: valuation.ts rebuild|status|verify --user <email> [--force]\n" +
  "       valuation.ts explain --user <email> --instrument <symbol|id> --date YYYY-MM-DD [--account <id>]";

async function userByEmail(email: string | undefined) {
  if (!email) throw new Error(USAGE);
  const user = await prisma.user.findUnique({ where: { email }, select: { id: true, email: true, baseCurrency: true } });
  if (!user) throw new Error(`No user with email ${email}`);
  return user;
}

function table(rows: Array<Record<string, unknown>>) {
  if (rows.length) console.table(rows);
  else console.log("  (none)");
}

async function rebuild(email: string | undefined) {
  const user = await userByEmail(email);
  const started = Date.now();
  const result = await rebuildValuation(prisma, user.id, { force: process.argv.includes("--force") });
  console.log(`rebuild: ${result.status}${result.runId ? ` run ${result.runId}` : ""} in ${Date.now() - started} ms`);
  if (result.status === "BUILT") await printRun(user.id);
}

async function printRun(userId: string) {
  const state = await getValuationState(prisma, userId);
  const run = state.activeRun;
  if (!run) {
    console.log("No active run.");
    return;
  }
  console.log(
    `Active run ${run.id}: ${run.status}, engine v${run.engineVersion}, ${run.baseCurrency}, ${run.timeZone}, ` +
      `${run.fromDate ? fromDbDate(run.fromDate) : "-"} → ${run.toDate ? fromDbDate(run.toDate) : "-"}, ` +
      `latest market close ${run.latestPriceDate ? fromDbDate(run.latestPriceDate) : "none"}`
  );
  console.log(
    `Built ${run.finishedAt?.toISOString() ?? "-"} in ${run.durationMs ?? "-"} ms; current: ${state.isCurrent ? "yes" : "NO (inputs changed)"}; ` +
      `a build is running: ${state.running ? "yes" : "no"}`
  );
  const stats = (run.stats ?? {}) as Record<string, unknown>;
  const { latestDay, positionDaysBySource, splitCheck, timings, issues, ...counts } = stats;
  console.log("Counts:", counts);
  console.log("Timings:", timings);
  console.log("Position-days by price source (open positions):", positionDaysBySource);
  console.log("Split check:", splitCheck);
  console.log("Latest day:", latestDay);
  const latest = latestDay as { holdingsValue?: string; marketPricedValue?: string } | null | undefined;
  if (latest?.holdingsValue && D(latest.holdingsValue).gt(0)) {
    console.log(`Share of securities value priced from market data: ${D(latest.marketPricedValue ?? 0).div(latest.holdingsValue).times(100).toDecimalPlaces(2).toFixed(2)}%`);
  }
  console.log("Issues:", issues);
}

async function status(email: string | undefined) {
  const user = await userByEmail(email);
  await printRun(user.id);
  const state = await prisma.valuationState.findUnique({ where: { userId: user.id }, select: { activeRunId: true } });
  if (!state?.activeRunId) return;
  const issues = await prisma.valuationIssue.findMany({
    where: { userId: user.id, runId: state.activeRunId },
    orderBy: [{ kind: "asc" }, { date: "asc" }]
  });
  const grouped = new Map<string, typeof issues>();
  for (const issue of issues) {
    const key = `${issue.kind} (${issue.severity})`;
    grouped.set(key, [...(grouped.get(key) ?? []), issue]);
  }
  console.log("\nIssues by kind:");
  for (const [key, list] of grouped) {
    console.log(`  ${key}: ${list.length}`);
    for (const issue of list.slice(0, 5)) {
      console.log(`    - ${(issue.detail as { message?: string }).message ?? ""}`);
    }
    if (list.length > 5) console.log(`    … ${list.length - 5} more`);
  }
}

async function explain(email: string | undefined) {
  const user = await userByEmail(email);
  const instrumentArg = arg("instrument");
  const date = arg("date") as LocalDate | undefined;
  if (!instrumentArg || !date || !isLocalDate(date)) throw new Error(USAGE);
  const inputs = await loadValuationInputs(prisma, user.id);
  const matches = [...inputs.instruments.entries()].filter(
    ([id, instrument]) => id === instrumentArg || instrument.symbol?.toUpperCase() === instrumentArg.toUpperCase()
  );
  if (!matches.length) throw new Error(`No instrument ${instrumentArg} in this user's ledger`);
  if (matches.length > 1) {
    table(matches.map(([id, i]) => ({ id, name: i.name, symbol: i.symbol })));
    throw new Error("Several instruments match; pass the id");
  }
  const [instrumentId, instrument] = matches[0];
  const { resolver, fx, fallback } = buildPricing(inputs);
  const explanation = resolver.explain(instrumentId, date);
  const show = (value: unknown): unknown =>
    value instanceof Decimal ? value.toFixed() : Array.isArray(value) ? value.map(show) : value && typeof value === "object"
      ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, show(v)]))
      : value;

  console.log(`${instrument.name} (${instrument.symbol ?? "no symbol"}) ${instrumentId} on ${date}`);
  console.log("Link:", show(explanation.link));
  console.log("1. Market path:", show(explanation.market));
  console.log("2. Fallback chain:", show({ ...explanation.fallback, previous: undefined, next: undefined }));
  console.log("   previous anchor:", show(explanation.fallback?.previous));
  console.log("   next anchor:", show(explanation.fallback?.next));
  const anchors = fallback.get(instrumentId)?.anchors ?? [];
  console.log(`   ${anchors.length} anchors in ${fallback.get(instrumentId)?.currency ?? "-"}, ${anchors.filter((a) => a.kind === "BROKER").length} from broker snapshots`);
  console.log("Result:", show(explanation.result));
  if (explanation.result.currency) {
    const rate = fx.rate(explanation.result.currency, inputs.baseCurrency, date);
    console.log(`FX ${explanation.result.currency}→${inputs.baseCurrency} (per major unit):`, show(rate));
    if (!rate && majorCurrency(explanation.result.currency) !== inputs.baseCurrency) console.log("  no rate: the position counts as UNPRICED");
  }

  const state = await prisma.valuationState.findUnique({ where: { userId: user.id }, select: { activeRunId: true } });
  if (state?.activeRunId) {
    const rows = await prisma.positionDay.findMany({
      where: { userId: user.id, runId: state.activeRunId, instrumentId, date: toDbDate(date), ...(arg("account") ? { accountId: arg("account") } : {}) }
    });
    console.log(`Stored PositionDay rows in active run ${state.activeRunId}:`);
    table(
      rows.map((row) => ({
        account: row.accountId,
        quantity: row.quantity.toString(),
        price: row.price?.toString() ?? null,
        currency: row.priceCurrency,
        priceDate: row.priceDate ? fromDbDate(row.priceDate) : null,
        source: row.priceSource,
        fxRate: row.fxRate?.toString() ?? null,
        value: row.value.toString()
      }))
    );
  }
}

async function verify(email: string | undefined) {
  const user = await userByEmail(email);
  let started = Date.now();
  const inputs = await loadValuationInputs(prisma, user.id);
  const loadMs = Date.now() - started;
  started = Date.now();
  const result = computeValuation(inputs);
  const computeMs = Date.now() - started;
  console.log(
    `Recomputed in memory: load ${loadMs} ms, compute ${computeMs} ms; ${result.portfolioDays.length} portfolio days, ` +
      `${result.positionDays.length} position days, ${result.issues.length} issues, ${result.fromDate ?? "-"} → ${result.toDate}`
  );
  console.log(`Market prices loaded: ${[...inputs.prices.values()].reduce((n, list) => n + list.length, 0)} closes for ${inputs.prices.size} listings; FX rows: ${inputs.fxRows.length}`);

  const identity = checkDailyIdentity(result);
  console.log(`Daily identity: ${identity.length ? `${identity.length} VIOLATIONS` : "holds exactly"} over ${result.portfolioDays.length} account-days`);
  table(identity.slice(0, 20));

  const ledger = await getLedgerHoldings(prisma, user.id);
  const closing = checkClosingAgainstLedger(result, ledger, inputs.baseCurrency);
  console.log(
    `Last day vs getLedgerHoldings(): ${closing.length ? `${closing.length} PROBLEMS` : "quantities and cash match"} ` +
      `(${ledger.holdings.length} holdings, ${ledger.cash.length} cash balances)`
  );
  for (const problem of closing.slice(0, 20)) console.log(`  - ${problem}`);

  const state = await getValuationState(prisma, user.id);
  if (!state.activeRun) {
    console.log("No active run to compare.");
  } else if (!state.isCurrent) {
    console.log(`Active run ${state.activeRun.id} is not current (inputs changed); rebuild before comparing stored rows.`);
  } else {
    const runId = state.activeRun.id;
    const [portfolioRows, positionRows] = await Promise.all([
      prisma.portfolioDay.findMany({ where: { userId: user.id, runId } }),
      prisma.positionDay.findMany({ where: { userId: user.id, runId } })
    ]);
    const mismatches: string[] = [];
    const money = ["holdingsValue", "cashValue", "totalValue", "deposits", "withdrawals", "externalFlow", "dividends", "interest", "fees", "fxEffect", "realisedGain", "costBasis", "marketPricedValue"] as const;
    const memoryDays = new Map(result.portfolioDays.map((row) => [`${row.accountId}|${row.date}`, row]));
    for (const stored of portfolioRows) {
      const memory = memoryDays.get(`${stored.accountId}|${fromDbDate(stored.date)}`);
      if (!memory) {
        mismatches.push(`extra PortfolioDay ${stored.accountId} ${fromDbDate(stored.date)}`);
        continue;
      }
      for (const field of money) if (!D(stored[field]).eq(memory[field])) mismatches.push(`PortfolioDay ${stored.accountId} ${memory.date} ${field}`);
      if (stored.unpricedPositions !== memory.unpricedPositions) mismatches.push(`PortfolioDay ${stored.accountId} ${memory.date} unpricedPositions`);
    }
    const positionMoney = ["quantity", "value", "tradeCash", "income", "fees", "fxEffect", "realisedGain", "costBasis", "inKindFlow"] as const;
    const memoryPositions = new Map(result.positionDays.map((row) => [`${row.accountId}|${row.instrumentId}|${row.date}`, row]));
    for (const stored of positionRows) {
      const memory = memoryPositions.get(`${stored.accountId}|${stored.instrumentId}|${fromDbDate(stored.date)}`);
      if (!memory) {
        mismatches.push(`extra PositionDay ${stored.accountId} ${stored.instrumentId} ${fromDbDate(stored.date)}`);
        continue;
      }
      for (const field of positionMoney) if (!D(stored[field]).eq(memory[field])) mismatches.push(`PositionDay ${stored.instrumentId} ${memory.date} ${field}`);
      if (stored.priceSource !== memory.priceSource) mismatches.push(`PositionDay ${stored.instrumentId} ${memory.date} priceSource`);
      const price = memory.price?.toDecimalPlaces(10);
      if ((stored.price === null) !== (price === undefined) || (price && stored.price && !D(stored.price).eq(price))) {
        mismatches.push(`PositionDay ${stored.instrumentId} ${memory.date} price`);
      }
    }
    if (portfolioRows.length !== result.portfolioDays.length) mismatches.push(`PortfolioDay count ${portfolioRows.length} vs ${result.portfolioDays.length}`);
    if (positionRows.length !== result.positionDays.length) mismatches.push(`PositionDay count ${positionRows.length} vs ${result.positionDays.length}`);
    console.log(
      `Stored rows of active run ${runId} vs recomputation: ${mismatches.length ? `${mismatches.length} MISMATCHES` : "identical"} ` +
        `(${portfolioRows.length} portfolio days, ${positionRows.length} position days)`
    );
    for (const mismatch of mismatches.slice(0, 20)) console.log(`  - ${mismatch}`);
  }
  if (identity.length || closing.length) process.exitCode = 2;
}

async function main() {
  const command = process.argv[2];
  const email = arg("user");
  if (command === "rebuild") await rebuild(email);
  else if (command === "status") await status(email);
  else if (command === "explain") await explain(email);
  else if (command === "verify") await verify(email);
  else throw new Error(USAGE);
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
