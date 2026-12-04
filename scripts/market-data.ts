/**
 * Market-data operations (docs/analytics/TECH_PLAN.md section 2.8).
 *
 *   npx tsx scripts/market-data.ts status [--all] [--user <email>]
 *   npx tsx scripts/market-data.ts resolve --user <email> [--dry-run | --suggest] [--all] [--instrument <id|symbol>]...
 *   npx tsx scripts/market-data.ts refresh [--full] [--symbol <yahooSymbol>]... [--user <email>]
 *   npx tsx scripts/market-data.ts link <instrumentId|symbol> <yahooSymbol> [--currency <code>] [--note <text>] [--force] [--as <adminEmail>]
 *   npx tsx scripts/market-data.ts no-market-data <instrumentId|symbol>... [--note <text>] [--as <adminEmail>]
 *   npx tsx scripts/market-data.ts no-market-data --unresolved-closed --user <email> [--dry-run] [--note <text>] [--as <adminEmail>]
 *   npx tsx scripts/market-data.ts prune
 *
 * Network commands (resolve, refresh, link) need MARKET_DATA_ENABLED=true. Requests carry
 * tickers, identifiers, and date ranges only. Output never includes quantities, amounts, or
 * trade prices. `refresh` runs without a time budget and rebuilds no valuation; changed
 * listings make valuations stale, and each user's next rebuild picks them up.
 *
 * Shared data needs no user. Anything that needs a user's ledger (resolution's trade-price
 * cross-check, which instruments are held) names that user with --user and reads only that
 * user's rows, unlocked with that user's password (PORTFOLYTICS_PASSWORD or a prompt) or, with
 * `--recovery-code`, their recovery code: `resolve` and `refresh --user`
 * resolve that user's instruments, `status --user` marks that user's open positions, and
 * `link` cross-checks against the acting admin's own trades. A listing whose provider states no
 * quote currency is linked only with `--currency`, which records that currency as the admin's
 * statement (marked `*` in the CCY column, as is any currency no provider stated); automatic
 * resolution never takes such a listing.
 *
 * `resolve --suggest` asks Claude Haiku for candidate listings when no provider listing passes
 * (it needs ANTHROPIC_API_KEY); the request carries one instrument's shared catalogue facts, and
 * each suggestion must still pass the price check. It is refused with `--dry-run`: a model request
 * is paid for and writes its audit row and the shared suggestion cache, so it cannot be a dry run.
 *
 * `resolve` prints, per instrument, what happened to its link (WRITTEN): `published`, `kept` (the
 * existing usable link stays, its retry day moved), or `skipped` (another decision was recorded,
 * or the facts or the listing's currency changed, while this one was made: nothing written). A
 * kept link's row shows the kept listing; a listing accepted but not published is listed below
 * the table as the evaluated candidate.
 */
import { MarketLinkStatus, UserRole } from "@prisma/client";
import { env } from "@/lib/env";
import { loadUserInstrumentFacts } from "@/lib/ledger/instrument-facts";
import { listMarketLinks, MarketLinkError, setManualMarketLink } from "@/lib/market-data/links";
import { createDefaultMarketDataProviders } from "@/lib/market-data/providers";
import { pruneMarketDataFetches } from "@/lib/market-data/prune";
import { summarizeRefresh } from "@/lib/market-data/jobs";
import { refreshMarketData } from "@/lib/market-data/refresh";
import { describePriceCheck, resolveInstrumentLinks, type LinkResolutionResult, type PriceCheck } from "@/lib/market-data/resolution";
import type { SuggestionSource } from "@/lib/market-data/suggestion-source";
import { createDefaultSuggestionProvider, createSuggestionSource } from "@/lib/market-data/suggestions";
import { prisma } from "@/lib/prisma";
import { ScriptRefusal } from "@/lib/script-errors";
import { unlockScriptVault } from "@/lib/vault/context";

type Args = { positional: string[]; flags: Set<string>; values: Map<string, string[]> };

const VALUE_FLAGS = new Set(["note", "as", "instrument", "symbol", "user", "currency"]);

function parseArgs(argv: string[]): Args {
  const args: Args = { positional: [], flags: new Set(), values: new Map() };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token.startsWith("--")) {
      const name = token.slice(2);
      if (VALUE_FLAGS.has(name)) {
        const value = argv[index + 1];
        if (value === undefined) throw new Error(`--${name} needs a value`);
        args.values.set(name, [...(args.values.get(name) ?? []), value]);
        index += 1;
      } else {
        args.flags.add(name);
      }
    } else {
      args.positional.push(token);
    }
  }
  return args;
}

/** The --user's instrument facts, or null without --user. */
async function userFacts(args: Args, required: boolean) {
  const email = args.values.get("user")?.[0];
  if (!email) {
    if (required) throw new Error("This command reads one user's ledger: pass --user <email>");
    return null;
  }
  return loadUserInstrumentFacts(prisma, await unlockAs(email, args));
}

/** Unlocks one user's vault for a command that reads that user's ledger. */
async function unlockAs(email: string, args: Args) {
  const argv = ["--user", email, ...(args.flags.has("recovery-code") ? ["--recovery-code"] : [])];
  return (await unlockScriptVault({ prisma, argv })).context;
}

function providers() {
  return createDefaultMarketDataProviders(env);
}

function table(rows: string[][]): string {
  const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => (row[column] ?? "").length)));
  return rows.map((row) => row.map((cell, column) => (cell ?? "").padEnd(widths[column])).join("  ").trimEnd()).join("\n");
}

async function findInstrumentIds(reference: string): Promise<string[]> {
  const byId = await prisma.instrument.findUnique({ where: { id: reference }, select: { id: true } });
  if (byId) return [byId.id];
  const bySymbol = await prisma.instrument.findMany({
    where: { symbol: { equals: reference, mode: "insensitive" } },
    select: { id: true, name: true, symbol: true, exchange: true }
  });
  if (bySymbol.length === 0) throw new Error(`No instrument with id or symbol ${reference}`);
  return bySymbol.map((row) => row.id);
}

async function oneInstrument(reference: string): Promise<string> {
  const ids = await findInstrumentIds(reference);
  if (ids.length > 1) throw new Error(`${reference} matches ${ids.length} instruments (${ids.join(", ")}); pass the instrument id`);
  return ids[0];
}

async function adminActor(email: string | undefined) {
  const user = email
    ? await prisma.user.findUnique({ where: { email }, select: { id: true, role: true, email: true } })
    : await prisma.user.findFirst({ where: { role: UserRole.ADMIN }, orderBy: { createdAt: "asc" }, select: { id: true, role: true, email: true } });
  if (!user) throw new Error(email ? `No user with email ${email}` : "No ADMIN user exists; pass --as <adminEmail>");
  if (user.role !== UserRole.ADMIN) throw new Error(`${user.email} is not an ADMIN`);
  return user;
}

function checkText(check: PriceCheck | null | undefined): string {
  return check ? describePriceCheck(check) : "-";
}

function printResolution(results: LinkResolutionResult[]) {
  const rows = [["SYMBOL", "HELD", "STATUS", "WRITTEN", "LISTING", "METHOD", "CCY", "CROSS-CHECK", "CANDIDATES TRIED"]];
  for (const result of results) {
    rows.push([
      result.ledgerSymbol ?? result.name,
      result.held ? "open" : "closed",
      result.status,
      result.publication,
      result.symbol ?? "-",
      result.method ?? "-",
      result.quoteCurrency ? `${result.quoteCurrency}${result.currencyInferred ? "*" : ""}` : "-",
      checkText(result.priceCheck),
      result.candidates.map((candidate) => `${candidate.symbol}:${candidate.outcome}`).join(" ") || "(none)"
    ]);
  }
  console.log(table(rows));
  // Only a link this run kept: a result another decision overtook also carries what it evaluated.
  const kept = results.filter((result) => result.publication === "kept" && result.evaluated !== null);
  if (kept.length) {
    console.log("\nKept (another listing was accepted while the comparison was incomplete; the row above is the kept link):");
    for (const result of kept) {
      const evaluated = result.evaluated!;
      console.log(
        `  ${result.ledgerSymbol ?? result.name}: evaluated ${evaluated.symbol} (${evaluated.status}, ${evaluated.method}, ` +
          `${evaluated.quoteCurrency}${evaluated.currencyInferred ? "*" : ""}), not published; cross-check: ${checkText(evaluated.priceCheck)}`
      );
    }
  }
  const skipped = results.filter((result) => result.publication === "skipped");
  if (skipped.length) {
    console.log("\nNot published (the link, the catalogue's identifiers, or the listing's currency changed while it was resolved; it stays as it was):");
    for (const result of skipped) console.log(`  ${result.ledgerSymbol ?? result.name}: found ${result.status}${result.symbol ? ` ${result.symbol}` : ""}, not written`);
  }
  const failed = results.filter((result) => result.status !== MarketLinkStatus.RESOLVED && result.status !== MarketLinkStatus.RESOLVED_UNVERIFIED);
  if (failed.length) {
    console.log("\nNot resolved:");
    for (const result of failed) {
      console.log(`  ${result.ledgerSymbol ?? result.name} [${result.held ? "open" : "closed"}] ${result.status}`);
      for (const candidate of result.candidates) console.log(`    ${candidate.method} ${candidate.symbol}: ${candidate.outcome}${candidate.detail ? ` (${candidate.detail})` : ""}`);
    }
  }
}

async function commandStatus(args: Args) {
  const rows = await listMarketLinks(prisma);
  const facts = await userFacts(args, false);
  const held = new Set([...(facts?.values() ?? [])].filter((entry) => entry.held).map((entry) => entry.instrument.id));
  const header = ["SYMBOL", "HELD", "LINK", "METHOD", "LISTING", "CCY", "LISTING STATUS", "HISTORY", "LAST ERROR / CHECK"];
  const out = [header];
  for (const row of rows) {
    if (!args.flags.has("all") && row.link?.status === MarketLinkStatus.NO_MARKET_DATA && !held.has(row.instrumentId)) continue;
    const passed = row.link?.priceCheckPassed ?? null;
    const check = passed === null ? null : passed ? "cross-check passed" : "cross-check failed";
    out.push([
      row.symbol ?? row.name,
      !facts ? "-" : held.has(row.instrumentId) ? "open" : facts.has(row.instrumentId) ? "closed" : "-",
      row.link?.status ?? "NONE",
      row.link?.method ?? "-",
      row.listing?.symbol ?? "-",
      row.listing?.quoteCurrency ? `${row.listing.quoteCurrency}${row.listing.currencyOrigin === "provider" ? "" : "*"}` : "-",
      row.listing?.status ?? "-",
      row.listing?.historyFrom ? `${row.listing.historyFrom}..${row.listing.historyTo}` : "-",
      row.listing?.lastError ?? check ?? row.link?.note ?? ""
    ]);
  }
  console.log(table(out));

  const listings = await prisma.marketSymbol.findMany({
    include: { benchmarks: { select: { code: true } }, _count: { select: { prices: true, splits: true } } },
    orderBy: { symbol: "asc" }
  });
  const benchmarks = listings.filter((listing) => listing.benchmarks.length > 0);
  console.log("\nBenchmarks:");
  console.log(
    table([
      ["CODE", "LISTING", "CCY", "STATUS", "HISTORY", "CLOSES"],
      ...benchmarks.map((listing) => [
        listing.benchmarks.map((benchmark) => benchmark.code).join(","),
        listing.symbol,
        listing.quoteCurrency ?? "-",
        listing.status,
        listing.historyFrom ? `${listing.historyFrom.toISOString().slice(0, 10)}..${listing.historyTo?.toISOString().slice(0, 10)}` : "-",
        String(listing._count.prices)
      ])
    ])
  );

  const counts = rows.reduce<Record<string, number>>((acc, row) => {
    const key = row.link?.status ?? "NONE";
    acc[key] = (acc[key] ?? 0) + 1;
    return acc;
  }, {});
  const [prices, splits, fetches, fxRows, fxQuotes] = await Promise.all([
    prisma.marketPrice.count(),
    prisma.marketSplit.count(),
    prisma.marketDataFetch.count(),
    prisma.fxRate.count(),
    prisma.fxRate.groupBy({ by: ["quote"], _min: { date: true }, _max: { date: true }, _count: true })
  ]);
  console.log(`\nInstruments: ${rows.length}; links: ${Object.entries(counts).map(([key, value]) => `${key}=${value}`).join(", ")}`);
  console.log(`Listings: ${listings.length}; closes: ${prices}; splits: ${splits}; fetch rows: ${fetches}`);
  console.log(
    `FX rows: ${fxRows}; ${fxQuotes
      .map((row) => `${row.quote} ${row._min.date?.toISOString().slice(0, 10)}..${row._max.date?.toISOString().slice(0, 10)} (${row._count})`)
      .join(", ")}`
  );
  const openIssues = rows.filter(
    (row) => held.has(row.instrumentId) && row.link?.status !== MarketLinkStatus.RESOLVED && row.link?.status !== MarketLinkStatus.MANUAL
  );
  if (openIssues.length) console.log(`Open holdings without a verified link: ${openIssues.map((row) => `${row.symbol ?? row.name} (${row.link?.status ?? "NONE"})`).join(", ")}`);
}

async function commandResolve(args: Args) {
  const dryRun = args.flags.has("dry-run");
  // Before anything is read or asked: a model request writes its audit row and the shared cache.
  if (dryRun && args.flags.has("suggest")) {
    throw new ScriptRefusal("--suggest asks the model and records its answer, so it cannot run with --dry-run: drop one of the two flags");
  }
  const references = args.values.get("instrument") ?? [];
  const instrumentIds = references.length ? (await Promise.all(references.map(findInstrumentIds))).flat() : undefined;
  const started = Date.now();
  const facts = (await userFacts(args, true))!;
  let suggest: SuggestionSource | undefined;
  if (args.flags.has("suggest")) {
    const provider = createDefaultSuggestionProvider();
    if (!provider) throw new ScriptRefusal("--suggest needs ANTHROPIC_API_KEY and MARKET_DATA_ENABLED=true");
    suggest = createSuggestionSource({ prisma, provider });
  }
  // No budget: the command line has no deadline.
  const report = await resolveInstrumentLinks({ prisma, providers: providers(), now: new Date(), dryRun, instrumentIds, all: args.flags.has("all"), facts, suggest });
  printResolution(report.results);
  console.log(
    `\n${dryRun ? "DRY RUN (nothing written): " : ""}considered ${report.considered}; resolved ${report.resolved}; unverified ${report.unverified}; ` +
      `price check failed ${report.priceCheckFailed}; unresolved ${report.unresolved}; ` +
      `published ${report.published}, kept ${report.kept}, not published ${report.publicationSkipped}; requests yahoo ${report.requests.yahoo}, ` +
      `openfigi ${report.requests.openfigi}, frankfurter ${report.requests.frankfurter}; ${((Date.now() - started) / 1000).toFixed(1)} s`
  );
  if (report.figiUnavailable) console.log(`OpenFIGI problems: ${report.figiUnavailable}`);
  if (report.rateLimited) console.log("RATE LIMITED: stopped early; the remaining instruments are still due");
}

async function commandRefresh(args: Args) {
  const started = Date.now();
  const report = await refreshMarketData({
    prisma,
    providers: providers(),
    now: new Date(),
    full: args.flags.has("full"),
    symbols: args.values.get("symbol"),
    resolveFor: (await userFacts(args, false)) ?? undefined
  });
  console.log(summarizeRefresh(report));
  if (report.fx) {
    console.log(
      `FX: ${report.fx.currencies.join(",")} ${report.fx.range ? `${report.fx.range.from}..${report.fx.range.to}` : "(nothing needed)"}` +
        `${report.fx.full ? " full" : ""}; rows ${report.fx.rowsWritten}${report.fx.missing.length ? `; not published by ECB: ${report.fx.missing.join(",")}` : ""}`
    );
  }
  console.log(`Listings changed: ${report.changedMarketSymbolIds.length}; ${((Date.now() - started) / 1000).toFixed(1)} s`);
}

async function commandLink(args: Args) {
  const [reference, symbol] = args.positional;
  if (!reference || !symbol) throw new Error("Usage: link <instrumentId|symbol> <yahooSymbol> [--currency <code>] [--note <text>] [--force]");
  const currency = args.values.get("currency")?.[0];
  const instrumentId = await oneInstrument(reference);
  const actor = await adminActor(args.values.get("as")?.[0]);
  try {
    const result = await setManualMarketLink({
      prisma,
      providers: providers(),
      actor,
      instrumentId,
      input: { symbol, force: args.flags.has("force"), ...(currency !== undefined ? { currency } : {}) },
      note: args.values.get("note")?.[0],
      // The cross-check uses the acting admin's own trades in the instrument, if any.
      facts: (await loadUserInstrumentFacts(prisma, await unlockAs(actor.email, args))).get(instrumentId)
    });
    console.log(`${reference} → ${result.symbol}: ${result.status}${result.forced ? " (forced)" : ""}; cross-check: ${checkText(result.priceCheck)}`);
  } catch (error) {
    if (error instanceof MarketLinkError) {
      console.error(`Refused (${error.status}): ${error.message}`);
      if (error.priceCheck) console.error(`Cross-check: ${checkText(error.priceCheck)}`);
      process.exitCode = 1;
      return;
    }
    throw error;
  }
}

async function commandNoMarketData(args: Args) {
  const actor = await adminActor(args.values.get("as")?.[0]);
  const note = args.values.get("note")?.[0];
  let instrumentIds: string[];
  if (args.flags.has("unresolved-closed")) {
    const facts = (await userFacts(args, true))!;
    const held = new Set([...facts.values()].filter((entry) => entry.held).map((entry) => entry.instrument.id));
    const links = await prisma.instrumentMarketLink.findMany({
      where: { status: { in: [MarketLinkStatus.UNRESOLVED, MarketLinkStatus.PRICE_CHECK_FAILED] } },
      include: { instrument: { select: { symbol: true, name: true } } }
    });
    const closed = links.filter((link) => facts.has(link.instrumentId) && !held.has(link.instrumentId));
    console.log(`${closed.length} unresolved links on closed positions: ${closed.map((link) => link.instrument.symbol ?? link.instrument.name).join(", ")}`);
    const skippedOpen = links.length - closed.length;
    if (skippedOpen) console.log(`${skippedOpen} unresolved link(s) on open positions left alone`);
    if (args.flags.has("dry-run")) return;
    instrumentIds = closed.map((link) => link.instrumentId);
  } else {
    if (args.positional.length === 0) throw new Error("Usage: no-market-data <instrumentId|symbol>... | --unresolved-closed");
    instrumentIds = await Promise.all(args.positional.map(oneInstrument));
  }
  for (const instrumentId of instrumentIds) {
    await setManualMarketLink({ prisma, actor, instrumentId, input: { noMarketData: true }, note });
  }
  console.log(`Marked ${instrumentIds.length} instrument(s) NO_MARKET_DATA`);
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);
  switch (command) {
    case "status":
      return commandStatus(args);
    case "resolve":
      return commandResolve(args);
    case "refresh":
      return commandRefresh(args);
    case "link":
      return commandLink(args);
    case "no-market-data":
      return commandNoMarketData(args);
    case "prune": {
      const { cleared } = await pruneMarketDataFetches(prisma, new Date());
      console.log(`Cleared ${cleared} retained response bodies`);
      return;
    }
    default:
      console.error("Usage: market-data.ts status | resolve | refresh | link | no-market-data | prune (see the header comment)");
      process.exitCode = 2;
  }
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
