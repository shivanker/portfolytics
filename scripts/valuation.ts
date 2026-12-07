/**
 * Valuation operations (docs/analytics/TECH_PLAN.md section 9, WP2).
 *
 *   npx tsx scripts/valuation.ts rebuild --user <email> [--force]
 *   npx tsx scripts/valuation.ts status  --user <email>
 *   npx tsx scripts/valuation.ts explain --user <email> --instrument <symbol|id> --date YYYY-MM-DD [--account <id>]
 *   npx tsx scripts/valuation.ts verify  --user <email>
 *
 * `rebuild` runs one build (the same rebuild the import and Update-now routes run) and stores
 * it. `status` shows the stored build, whether it is current, coverage on its last day, and its
 * issues. `explain` prints the price source chain for one instrument on one day (on the valuation
 * date with the live quote's decision, and each live exchange-rate leg's, WP31), plus the
 * stored position-days for it, and says when the user's own listing choice (WP28) replaces the
 * shared link. `verify` recomputes in memory (writes nothing) and checks the
 * daily identity, the last day against `getLedgerHoldings()`, and that the stored snapshot
 * equals the recomputation (its encoded bytes, and row by row).
 *
 * The valuation snapshot is a derived cache; nothing here writes ledger rows. Run with
 * DATABASE_URL and DIRECT_DATABASE_URL pointing at the database to use. Every command unlocks
 * the user's vault with their password (PORTFOLYTICS_PASSWORD or a prompt) or, with
 * `--recovery-code`, their recovery code.
 */
import type { LocalDate } from "@/lib/analytics/types";
import { isLocalDate } from "@/lib/analytics/dates";
import { D, Decimal } from "@/lib/decimal";
import { getLedgerHoldings } from "@/lib/ledger/holdings";
import { prisma } from "@/lib/prisma";
import { checkClosingAgainstLedger, checkDailyIdentity } from "@/lib/valuation/checks";
import { buildPricing, computeValuation } from "@/lib/valuation/engine";
import { majorCurrency } from "@/lib/valuation/fx-resolver";
import { loadValuationInputs } from "@/lib/valuation/inputs";
import { getValuationState, rebuildValuation } from "@/lib/valuation/persist";
import { decodeAllRows, decodeSummary, encodeValuationSnapshot, PRICE_ROUNDING, SNAPSHOT_MONEY_DECIMALS, transferSummaryOf } from "@/lib/valuation/snapshot";
import { readSnapshotBlobs } from "@/lib/valuation/snapshot-store";
import { SCRIPT_UNLOCK_USAGE, unlockScriptVault, type VaultContext } from "@/lib/vault/context";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

const USAGE =
  "Usage: valuation.ts rebuild|status|verify --user <email> [--force]\n" +
  "       valuation.ts explain --user <email> --instrument <symbol|id> --date YYYY-MM-DD [--account <id>]";

async function userByEmail(email: string | undefined) {
  if (!email) throw new Error(`${USAGE}\n${SCRIPT_UNLOCK_USAGE}`);
  const { context, user } = await unlockScriptVault({ prisma });
  return { ...user, vault: context };
}

function table(rows: Array<Record<string, unknown>>) {
  if (rows.length) console.table(rows);
  else console.log("  (none)");
}

async function rebuild(email: string | undefined) {
  const user = await userByEmail(email);
  const started = Date.now();
  const result = await rebuildValuation(prisma, user.vault, { force: process.argv.includes("--force") });
  console.log(`rebuild: ${result.status}${result.runId ? ` run ${result.runId}` : ""} in ${Date.now() - started} ms`);
  if (result.status === "BUILT") await printRun(user.vault);
}

async function printRun(vault: VaultContext) {
  const state = await getValuationState(prisma, vault);
  const run = state.snapshot;
  if (!run) {
    console.log(`No stored valuation.${state.lastFailedAt ? ` The last build failed at ${state.lastFailedAt.toISOString()}.` : ""}`);
    return null;
  }
  console.log(
    `Stored build ${run.id}: engine v${run.engineVersion}, ${run.baseCurrency}, ${run.timeZone}, ` +
      `${run.fromDate ?? "-"} → ${run.toDate}, latest market close ${run.latestPriceDate ?? "none"}`
  );
  console.log(
    `Built ${run.builtAt.toISOString()} in ${run.durationMs ?? "-"} ms (compute ${run.computeMs ?? "-"} ms); current: ${state.isCurrent ? "yes" : "NO (inputs changed)"}; ` +
      `a build is running: ${state.running ? "yes" : "no"}${state.lastFailedAt ? `; a later build failed at ${state.lastFailedAt.toISOString()}` : ""}`
  );
  const blobs = await readSnapshotBlobs(prisma, vault, run.id);
  if (!blobs) return null;
  console.log(`Blob sizes: summary ${blobs.summary.length} B, account-days ${blobs.accountDays.length} B, position-days ${blobs.positionDays.length} B`);
  const summary = decodeSummary(blobs.summary);
  const { latestDay, positionDaysBySource, splitCheck, issues, ...counts } = summary.stats;
  console.log("Counts:", counts);
  console.log("Position-days by price source (open positions):", positionDaysBySource);
  console.log("Split check:", splitCheck);
  console.log("Latest day:", latestDay);
  if (summary.liveQuotes.length || summary.liveFx.length) {
    console.log(`Live on ${run.toDate}: ${summary.liveQuotes.length} instrument(s) priced from a live quote; live rates for ${summary.liveFx.map((r) => r.currency).join(", ") || "none"}`);
  }
  if (latestDay?.holdingsValue && D(latestDay.holdingsValue).gt(0)) {
    console.log(`Share of securities value priced from market data: ${D(latestDay.marketPricedValue ?? 0).div(latestDay.holdingsValue).times(100).toDecimalPlaces(2).toFixed(2)}%`);
  }
  console.log("Issues:", issues);
  return summary;
}

async function status(email: string | undefined) {
  const user = await userByEmail(email);
  const summary = await printRun(user.vault);
  if (!summary) return;
  const issues = [...summary.issues].sort((a, b) => (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : (a.date ?? "") < (b.date ?? "") ? -1 : (a.date ?? "") > (b.date ?? "") ? 1 : 0));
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
  const inputs = await loadValuationInputs(prisma, user.vault);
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
  const origin = inputs.links.get(instrumentId)?.origin ?? "SHARED";
  if (origin === "USER_LISTING") {
    const link = inputs.links.get(instrumentId);
    console.log(`  Priced from the user's own choice of listing ${link?.symbol ?? "-"}${link?.marketSymbolId ? "" : " (not stored: valued from ledger prices)"}${link?.userPriceCheck === "FAILED" ? "; their trade prices disagree with it" : ""}.`);
  } else if (origin === "USER_NO_MARKET_DATA") {
    console.log("  The user chose no market price: valued from their own trade prices.");
  } else {
    console.log("  From the shared link (no choice of the user's).");
  }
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
    // WP31: on the valuation date each euro leg that is not EUR may be live; the cross is live only when all pass.
    if (date === inputs.valuationDate && majorCurrency(explanation.result.currency) !== majorCurrency(inputs.baseCurrency)) {
      for (const currency of [...new Set([majorCurrency(explanation.result.currency), majorCurrency(inputs.baseCurrency)])].filter((c) => c !== "EUR")) {
        const decision = fx.liveDecision(currency, date);
        console.log(`  live ${currency} leg:`, decision ? (decision.use ? `used (${decision.rate.toFixed()} per euro)` : `set aside (${decision.reason})`) : "none");
      }
    }
  }

  const { snapshot } = await getValuationState(prisma, user.vault);
  const blobs = snapshot ? await readSnapshotBlobs(prisma, user.vault, snapshot.id) : null;
  if (snapshot && blobs) {
    const account = arg("account");
    const rows = decodeAllRows(blobs).positionDays.filter((row) => row.instrumentId === instrumentId && row.date === date && (!account || row.accountId === account));
    console.log(`Stored position-days in build ${snapshot.id}:`);
    table(
      rows.map((row) => ({
        account: row.accountId,
        quantity: row.quantity.toFixed(),
        price: row.price?.toFixed() ?? null,
        currency: row.priceCurrency,
        priceDate: row.priceDate,
        source: row.priceSource,
        fxRate: row.fxRate?.toFixed() ?? null,
        value: row.value.toFixed()
      }))
    );
  }
}

async function verify(email: string | undefined) {
  const user = await userByEmail(email);
  let started = Date.now();
  const inputs = await loadValuationInputs(prisma, user.vault);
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

  const ledger = await getLedgerHoldings(prisma, user.vault);
  const closing = checkClosingAgainstLedger(result, ledger, inputs.baseCurrency);
  console.log(
    `Last day vs getLedgerHoldings(): ${closing.length ? `${closing.length} PROBLEMS` : "quantities and cash match"} ` +
      `(${ledger.holdings.length} holdings, ${ledger.cash.length} cash balances)`
  );
  for (const problem of closing.slice(0, 20)) console.log(`  - ${problem}`);

  const state = await getValuationState(prisma, user.vault);
  let stored: "identical" | "different" | "none" = "none";
  if (!state.snapshot) {
    console.log("No stored valuation to compare.");
  } else if (!state.isCurrent) {
    console.log(`Stored build ${state.snapshot.id} is not current (inputs changed); rebuild before comparing it.`);
  } else {
    const blobs = await readSnapshotBlobs(prisma, user.vault, state.snapshot.id);
    if (!blobs) throw new Error("The stored build changed while it was being read; run verify again");
    // The recomputation, encoded exactly as a build stores it. Encoding is deterministic, so
    // equal bytes mean equal content; a row-by-row comparison names any difference.
    const fresh = encodeValuationSnapshot(result, transferSummaryOf(inputs.transferReview, result));
    const sameBytes = (["summary", "accountDays", "positionDays"] as const).filter((blob) => !fresh[blob].equals(blobs[blob]));
    const mismatches: string[] = sameBytes.map((blob) => `${blob} bytes differ`);
    const storedRows = decodeAllRows(blobs);
    const freshRows = decodeAllRows(fresh);
    const money = ["holdingsValue", "cashValue", "totalValue", "deposits", "withdrawals", "externalFlow", "dividends", "interest", "fees", "fxEffect", "realisedGain", "costBasis", "marketPricedValue"] as const;
    const freshDays = new Map(freshRows.portfolioDays.map((row) => [`${row.accountId}|${row.date}`, row]));
    for (const row of storedRows.portfolioDays) {
      const memory = freshDays.get(`${row.accountId}|${row.date}`);
      if (!memory) {
        mismatches.push(`extra account-day ${row.accountId} ${row.date}`);
        continue;
      }
      for (const field of money) if (!row[field].eq(memory[field])) mismatches.push(`account-day ${row.accountId} ${row.date} ${field}`);
      if (row.unpricedPositions !== memory.unpricedPositions) mismatches.push(`account-day ${row.accountId} ${row.date} unpricedPositions`);
    }
    const positionMoney = ["quantity", "value", "tradeCash", "income", "fees", "fxEffect", "realisedGain", "costBasis", "inKindFlow"] as const;
    const freshPositions = new Map(freshRows.positionDays.map((row) => [`${row.accountId}|${row.instrumentId}|${row.date}`, row]));
    for (const row of storedRows.positionDays) {
      const memory = freshPositions.get(`${row.accountId}|${row.instrumentId}|${row.date}`);
      if (!memory) {
        mismatches.push(`extra position-day ${row.accountId} ${row.instrumentId} ${row.date}`);
        continue;
      }
      for (const field of positionMoney) if (!row[field].eq(memory[field])) mismatches.push(`position-day ${row.instrumentId} ${row.date} ${field}`);
      for (const field of ["price", "fxRate"] as const) {
        const a = row[field];
        const b = memory[field];
        if ((a === null) !== (b === null) || (a && b && !a.eq(b))) mismatches.push(`position-day ${row.instrumentId} ${row.date} ${field}`);
      }
      if (row.priceSource !== memory.priceSource || row.priceCurrency !== memory.priceCurrency || row.priceDate !== memory.priceDate) {
        mismatches.push(`position-day ${row.instrumentId} ${row.date} price source`);
      }
    }
    if (storedRows.portfolioDays.length !== freshRows.portfolioDays.length) mismatches.push(`account-day count ${storedRows.portfolioDays.length} vs ${freshRows.portfolioDays.length}`);
    if (storedRows.positionDays.length !== freshRows.positionDays.length) mismatches.push(`position-day count ${storedRows.positionDays.length} vs ${freshRows.positionDays.length}`);
    if (JSON.stringify(storedRows.summary) !== JSON.stringify(freshRows.summary)) mismatches.push("summary (stats or issues) differs");
    stored = mismatches.length ? "different" : "identical";
    console.log(
      `Stored build ${state.snapshot.id} vs recomputation: ${mismatches.length ? `${mismatches.length} MISMATCHES` : "identical"} ` +
        `(${storedRows.portfolioDays.length} account-days, ${storedRows.positionDays.length} position-days, values rounded as stored: ` +
        `money ${SNAPSHOT_MONEY_DECIMALS} places, prices ${PRICE_ROUNDING} places)`
    );
    for (const mismatch of mismatches.slice(0, 20)) console.log(`  - ${mismatch}`);
  }
  if (identity.length || closing.length || stored === "different") process.exitCode = 2;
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
