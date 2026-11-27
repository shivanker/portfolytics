/**
 * Classification resolution (TECH_PLAN 6.2), applied at read time per field with precedence
 * user > seed > provider > heuristic > none. Classification is not a valuation input: editing
 * a label never triggers a rebuild.
 */
import { CLASSIFICATION_SEED, type SeedEntry } from "@/lib/analytics/classification/seed";
import { isTaxonomyValue } from "@/lib/analytics/classification/taxonomy";
import type { ClassificationField, ClassificationSource, ProviderHints, ResolvedClassification } from "@/lib/analytics/types";
import { UNCLASSIFIED_BUCKET } from "@/lib/analytics/types";

export const CLASSIFICATION_FIELDS: ClassificationField[] = ["assetClass", "vehicle", "sector", "region", "country"];

export type ClassifiableInstrument = {
  id: string;
  name: string;
  symbol: string | null;
  isin: string | null;
  figi: string | null;
  exchange: string | null;
  currency?: string | null;
};

export type PartialClassification = Partial<Record<ClassificationField, string>>;
export type SeedIndex = { byKey: Map<string, SeedEntry[]> };

export function buildSeedIndex(entries: SeedEntry[] = CLASSIFICATION_SEED): SeedIndex {
  const byKey = new Map<string, SeedEntry[]>();
  for (const entry of entries) {
    for (const key of entry.keys) {
      const normalised = key.toUpperCase();
      byKey.set(normalised, [...(byKey.get(normalised) ?? []), entry]);
    }
  }
  return { byKey };
}

export const defaultSeedIndex: SeedIndex = buildSeedIndex();

function majorCurrency(currency: string | null | undefined): string | null {
  if (!currency) return null;
  const upper = currency.trim().toUpperCase();
  return upper === "GBX" || currency.trim() === "GBp" ? "GBP" : upper;
}

export function seedClassification(instrument: ClassifiableInstrument, seed: SeedIndex): PartialClassification | null {
  const keys: string[] = [];
  if (instrument.isin) keys.push(`ISIN:${instrument.isin.toUpperCase()}`);
  if (instrument.figi) keys.push(`FIGI:${instrument.figi.toUpperCase()}`);
  if (instrument.symbol) {
    const symbol = instrument.symbol.toUpperCase();
    if (instrument.exchange) keys.push(`SYMBOL:${symbol}@${instrument.exchange.toUpperCase()}`);
    keys.push(`SYMBOL:${symbol}`);
  }
  const currency = majorCurrency(instrument.currency);
  for (const key of keys) {
    for (const entry of seed.byKey.get(key) ?? []) {
      const symbolKey = key.startsWith("SYMBOL:");
      if (symbolKey && entry.currency && currency && majorCurrency(entry.currency) !== currency) continue;
      return entry.classification;
    }
  }
  return null;
}

/** Provider hints from InstrumentMarketLink.providerHints (Yahoo instrumentType, OpenFIGI). */
export function providerClassification(hints: ProviderHints | null | undefined): PartialClassification {
  const out: PartialClassification = {};
  if (!hints) return out;
  const yahoo = hints.yahooInstrumentType?.toUpperCase() ?? null;
  const figi = hints.figiSecurityType?.toUpperCase() ?? null;
  if (yahoo === "EQUITY") Object.assign(out, { vehicle: "STOCK", assetClass: "EQUITY" });
  else if (yahoo === "ETF") out.vehicle = "ETF";
  else if (yahoo === "MUTUALFUND") out.vehicle = "FUND";
  else if (yahoo === "CRYPTOCURRENCY") Object.assign(out, { vehicle: "OTHER", assetClass: "CRYPTO" });
  if (!out.vehicle && figi) {
    if (figi === "COMMON STOCK" || figi === "ADR" || figi === "DEPOSITARY RECEIPT") Object.assign(out, { vehicle: "STOCK", assetClass: "EQUITY" });
    else if (figi === "REIT") Object.assign(out, { vehicle: "STOCK", assetClass: "EQUITY", sector: "REAL_ESTATE" });
    else if (figi === "ETP") out.vehicle = "ETF";
    else if (figi === "OPEN-END FUND" || figi === "UNIT") out.vehicle = "FUND";
    else if (figi === "CLOSED-END FUND") out.vehicle = "INVESTMENT_TRUST";
  }
  return out;
}

const US_VENUES = new Set(["XNAS", "NASDAQ", "XNYS", "NYSE", "ARCX", "BATS", "OTCM", "PINX", "NMS", "NYQ", "NGM", "NCM", "ASE", "PCX", "US", "XASE", "IEXG"]);
const UK_VENUES = new Set(["XLON", "LSE", "LON", "AIM"]);
const EUROPE_VENUES = new Set(["XETRA", "XETR", "XPAR", "XAMS", "MTA", "XMIL", "SIX", "XSWX", "EBS", "XMAD", "XBRU", "XLIS", "XSTO", "XCSE", "XHEL", "XOSL", "XDUB", "XWBO", "GER", "PAR", "AMS"]);
const JAPAN_VENUES = new Set(["XTKS", "TSE", "JPX"]);
const APAC_VENUES = new Set(["XHKG", "HKEX", "XASX", "ASX", "XSES", "SGX"]);
const OTHER_VENUES = new Set(["XTSE", "TSX", "XTSX", "TSXV"]);

const SUFFIX_REGION: Record<string, string> = {
  L: "UK",
  PA: "EUROPE_EX_UK",
  DE: "EUROPE_EX_UK",
  F: "EUROPE_EX_UK",
  AS: "EUROPE_EX_UK",
  MI: "EUROPE_EX_UK",
  SW: "EUROPE_EX_UK",
  SE: "EUROPE_EX_UK",
  MC: "EUROPE_EX_UK",
  BR: "EUROPE_EX_UK",
  LS: "EUROPE_EX_UK",
  ST: "EUROPE_EX_UK",
  CO: "EUROPE_EX_UK",
  HE: "EUROPE_EX_UK",
  OL: "EUROPE_EX_UK",
  IR: "EUROPE_EX_UK",
  VI: "EUROPE_EX_UK",
  T: "JAPAN",
  HK: "ASIA_PACIFIC_EX_JAPAN",
  AX: "ASIA_PACIFIC_EX_JAPAN",
  SI: "ASIA_PACIFIC_EX_JAPAN",
  TO: "OTHER",
  V: "OTHER"
};

/** A single stock's region from its listing venue (never used for funds). */
export function stockRegionFromListing(instrument: ClassifiableInstrument): string | null {
  const exchange = instrument.exchange?.trim().toUpperCase();
  if (exchange) {
    if (US_VENUES.has(exchange)) return "US";
    if (UK_VENUES.has(exchange)) return "UK";
    if (EUROPE_VENUES.has(exchange)) return "EUROPE_EX_UK";
    if (JAPAN_VENUES.has(exchange)) return "JAPAN";
    if (APAC_VENUES.has(exchange)) return "ASIA_PACIFIC_EX_JAPAN";
    if (OTHER_VENUES.has(exchange)) return "OTHER";
  }
  const symbol = instrument.symbol?.trim().toUpperCase() ?? "";
  const dot = symbol.lastIndexOf(".");
  if (dot > 0) {
    const suffix = symbol.slice(dot + 1);
    if (SUFFIX_REGION[suffix]) return SUFFIX_REGION[suffix];
  }
  if (symbol && dot < 0 && majorCurrency(instrument.currency) === "USD") return "US";
  return null;
}

const BOND_WORDS = /\b(bond|bonds|gilt|gilts|treasury|treasuries|corporate|aggregate|govt|government|fixed income)\b/i;
const EQUITY_WORDS = /(S&P|nasdaq|FTSE|MSCI|stoxx|dow jones|russell|nikkei|topix|equity|equities|shares|dividend|titans|all-world)/i;

/** Name and venue heuristics (TECH_PLAN 6.2 step 4), given the vehicle resolved so far. */
export function heuristicClassification(instrument: ClassifiableInstrument, vehicleSoFar: string | null): PartialClassification {
  const name = instrument.name ?? "";
  const out: PartialClassification = {};
  const isEtc = /\bETC\b/i.test(name) || /physical (gold|silver|platinum|palladium|precious)/i.test(name);
  if (isEtc) out.vehicle = "ETC";
  else if (/UCITS ETF|\bETF\b/i.test(name)) out.vehicle = "ETF";
  else if (/investment trust/i.test(name)) out.vehicle = "INVESTMENT_TRUST";
  const vehicle = vehicleSoFar ?? out.vehicle ?? null;
  const fundLike = vehicle !== null && vehicle !== "STOCK";

  const preciousMetal = /\b(gold|silver|platinum|palladium|precious metals?)\b/i.test(name);
  if (preciousMetal || isEtc || /\b(commodity|commodities|roll yield)\b/i.test(name)) {
    Object.assign(out, { assetClass: "COMMODITY", sector: preciousMetal ? "PRECIOUS_METALS" : "COMMODITIES", region: "GLOBAL" });
    return out;
  }
  if (vehicle === "STOCK") {
    out.assetClass = "EQUITY";
    const region = stockRegionFromListing(instrument);
    if (region) out.region = region;
    return out;
  }
  if (!fundLike) return out;

  if (BOND_WORDS.test(name)) Object.assign(out, { assetClass: "BOND", sector: "FIXED_INCOME" });
  else if (/\b(property|real estate|REIT)\b/i.test(name)) Object.assign(out, { assetClass: "PROPERTY", sector: "REAL_ESTATE" });
  else if (EQUITY_WORDS.test(name)) out.assetClass = "EQUITY";

  if (!out.sector) {
    if (/information technology|\btech(nology)?\b|semiconductor|nasdaq/i.test(name)) out.sector = "INFORMATION_TECHNOLOGY";
    else if (/health ?care|biotech|pharma/i.test(name)) out.sector = "HEALTH_CARE";
    else if (/financ|\bbanks?\b/i.test(name)) out.sector = "FINANCIALS";
    else if (/\b(energy|oil)\b/i.test(name)) out.sector = "ENERGY";
    else if (/\butilities\b/i.test(name)) out.sector = "UTILITIES";
    else if (out.assetClass === "EQUITY") out.sector = "DIVERSIFIED";
  }

  // Economic exposure from the name; a fund never takes a region from its venue.
  if (/\bindia\b/i.test(name)) Object.assign(out, { region: "EMERGING", country: "IN" });
  else if (/emerging/i.test(name)) out.region = "EMERGING";
  else if (/\b(japan|nikkei|topix)\b/i.test(name)) out.region = "JAPAN";
  else if (/world ex[- ]?(us|usa)|ex[- ]us\b/i.test(name)) out.region = "GLOBAL_EX_US";
  else if (/\b(world|global|all-world|acwi|titans)\b/i.test(name)) out.region = "GLOBAL";
  else if (/S&P 500|nasdaq|dow jones industrial|russell|\bUSA?\b|america/i.test(name)) out.region = "US";
  // "Europe ex UK" names the UK only to exclude it.
  else if (/europe|stoxx|euro\b/i.test(name)) out.region = "EUROPE_EX_UK";
  else if (/FTSE (100|250|350|all-share)|\bUK\b|britain/i.test(name)) out.region = "UK";
  return out;
}

/** Keeps only taxonomy-valid values (a stored value outside the taxonomy is ignored). */
export function sanitizeClassification(input: PartialClassification | null | undefined): PartialClassification {
  const out: PartialClassification = {};
  if (!input) return out;
  for (const field of CLASSIFICATION_FIELDS) {
    const value = input[field];
    if (typeof value === "string" && value !== "" && isTaxonomyValue(field, value)) out[field] = value;
  }
  return out;
}

export function resolveClassification(input: {
  instrument: ClassifiableInstrument;
  hints: ProviderHints | null;
  seed: SeedIndex;
  override: PartialClassification | null;
}): ResolvedClassification {
  const user = sanitizeClassification(input.override);
  const seed = sanitizeClassification(seedClassification(input.instrument, input.seed));
  const provider = sanitizeClassification(providerClassification(input.hints));
  const vehicleSoFar = user.vehicle ?? seed.vehicle ?? provider.vehicle ?? null;
  const heuristic = sanitizeClassification(heuristicClassification(input.instrument, vehicleSoFar));
  const layers: Array<[ClassificationSource, PartialClassification]> = [
    ["user", user],
    ["seed", seed],
    ["provider", provider],
    ["heuristic", heuristic]
  ];
  const resolved = {} as ResolvedClassification;
  for (const field of CLASSIFICATION_FIELDS) {
    const hit = layers.find(([, layer]) => layer[field] !== undefined);
    resolved[field] = hit
      ? { value: hit[1][field] as string, source: hit[0] }
      : { value: field === "country" ? "" : UNCLASSIFIED_BUCKET, source: "none" };
  }
  return resolved;
}
