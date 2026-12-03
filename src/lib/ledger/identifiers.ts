import { isCatalogueInstitution } from "@/lib/ledger/institutions";

/**
 * Shapes an instrument's identifiers and name must have before they leave a statement format
 * (review 2, finding 3). An instrument row is shared: its symbol, ISIN, and name come from the
 * first importer's file, are shown to every later user whose file resolves to it, and the symbol
 * and ISIN are sent to the market-data providers. So a format holds a row out when one of them is
 * not of its shape, and resolution sends nothing that is not.
 *
 * The shapes accept every legitimate form the fixtures, the classification seed, and the brokers
 * the formats read use: share classes written with a dot, hyphen, slash, or space (`BRK.B`,
 * `BRK-B`, `BRK/B`, `BRK B`), exchange suffixes (`VUSA.L`, `ASML.AS`, `VNGA80.MI`), numeric tickers
 * (`0700`, `005930.KS`), lower-case letters in a broker's own ticker, and funds identified by ISIN
 * alone (no symbol at all).
 */

/**
 * A ticker: at most 24 characters of letters and digits in parts joined by single `.`, `-`, or
 * `/`, optionally one space before a share class of up to three characters (`BRK B`), and a
 * trailing dot (`RR.`).
 */
const TICKER = /^[A-Za-z0-9]+(?:[.\-/][A-Za-z0-9]+)*(?: [A-Za-z0-9]{1,3})?\.?$/;
export const MAX_TICKER_LENGTH = 24;

/** The longest instrument name kept (longer text is not a security name). */
export const MAX_INSTRUMENT_NAME_LENGTH = 120;

export function isTickerSymbol(value: string): boolean {
  return value.length <= MAX_TICKER_LENGTH && TICKER.test(value);
}

/** Whether `value` is an ISIN: two letters, nine letters or digits, and a check digit that agrees (ISO 6166). */
export function isIsin(value: string): boolean {
  if (!/^[A-Z]{2}[A-Z0-9]{9}\d$/.test(value)) return false;
  const digits = [...value.slice(0, 11)].map((c) => (c >= "0" && c <= "9" ? c : String(c.charCodeAt(0) - 55))).join("");
  let sum = 0;
  let double = true;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let digit = digits.charCodeAt(index) - 48;
    if (double) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    double = !double;
  }
  return (10 - (sum % 10)) % 10 === Number(value[11]);
}

/** Whether `value` is a FIGI's shape: twelve upper-case letters and digits. */
export function isFigi(value: string): boolean {
  return /^[A-Z0-9]{12}$/.test(value);
}

/** Whether `value` can be an instrument's name: printable text of at most `MAX_INSTRUMENT_NAME_LENGTH` characters. */
export function isInstrumentName(value: string): boolean {
  return value.length > 0 && value.length <= MAX_INSTRUMENT_NAME_LENGTH && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value);
}

/**
 * Checks a row's instrument identifiers and returns them as a format records them (an ISIN
 * upper-cased), or the reason the row is held out. `null` fields are absent.
 */
export function checkInstrumentText(input: { symbol?: string; isin?: string; name?: string }): { ok: true; symbol?: string; isin?: string; name?: string } | { ok: false; reason: string } {
  const symbol = input.symbol?.trim() || undefined;
  const isin = input.isin?.trim().toUpperCase() || undefined;
  const name = input.name?.trim() || undefined;
  if (symbol !== undefined && !isTickerSymbol(symbol)) {
    return { ok: false, reason: `The symbol "${symbol.slice(0, 40)}" is not a ticker (letters and digits, at most ${MAX_TICKER_LENGTH} characters)` };
  }
  if (isin !== undefined && !isIsin(isin)) {
    return { ok: false, reason: `The ISIN "${isin.slice(0, 40)}" is not a valid ISIN (12 characters ending in a check digit that agrees)` };
  }
  if (name !== undefined && !isInstrumentName(name)) {
    return { ok: false, reason: `The instrument name is longer than ${MAX_INSTRUMENT_NAME_LENGTH} characters or contains control characters` };
  }
  return { ok: true, symbol, isin, name };
}

/**
 * The modulus 10 "double add double" check digit CUSIP and FIGI share: each character's value
 * (a digit itself, `A` 10 to `Z` 35, then `*` 36, `@` 37, `#` 38), every second one doubled, the
 * digits of the results summed.
 */
function doubleAddDoubleCheckDigit(body: string): number {
  let sum = 0;
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index];
    let value = char >= "0" && char <= "9" ? char.charCodeAt(0) - 48 : char >= "A" && char <= "Z" ? char.charCodeAt(0) - 55 : 36 + "*@#".indexOf(char);
    if (index % 2 === 1) value *= 2;
    sum += Math.floor(value / 10) + (value % 10);
  }
  return (10 - (sum % 10)) % 10;
}

/** Whether `value` is a CUSIP: eight letters, digits, `*`, `@`, or `#`, and a check digit that agrees. */
export function isCusip(value: string): boolean {
  return /^[0-9A-Z*@#]{8}\d$/.test(value) && doubleAddDoubleCheckDigit(value.slice(0, 8)) === Number(value[8]);
}

/** FIGI prefixes the standard reserves because they would read as an ISIN's country code. */
const RESERVED_FIGI_PREFIXES = new Set(["BS", "BM", "GG", "GB", "GH", "KY", "VG"]);

/**
 * Whether `value` is a FIGI the catalogue may hold: two consonants (not a reserved pair), `G`,
 * eight consonants or digits, and a check digit that agrees. `isFigi` is the looser shape the
 * market-data request rule uses; a FIGI is written to the shared catalogue only when it passes
 * this one.
 */
export function isValidFigi(value: string): boolean {
  if (!/^[B-DF-HJ-NP-TV-Z]{2}G[B-DF-HJ-NP-TV-Z0-9]{8}\d$/.test(value)) return false;
  if (RESERVED_FIGI_PREFIXES.has(value.slice(0, 2))) return false;
  return doubleAddDoubleCheckDigit(value.slice(0, 11)) === Number(value[11]);
}

/** Whether `value` is an exchange code: upper-case letters and digits in parts joined by `.`, `-`, or `_`, at most 24 characters. */
export function isExchangeCode(value: string): boolean {
  return value.length <= 24 && /^[A-Z0-9]+(?:[._-][A-Z0-9]+)*$/.test(value);
}

/** Whether `value` is a currency code as the ledger records one: three upper-case letters (pence is `GBX`). */
export function isCurrencyCode(value: string): boolean {
  return /^[A-Z]{3}$/.test(value);
}

/** Whether `value` is an asset type: lower-case words joined by `_`, at most 24 characters (`fund`, `option`). */
export function isAssetType(value: string): boolean {
  return value.length <= 24 && /^[a-z]+(?:_[a-z]+)*$/.test(value);
}

/** Whether `value` is an Interactive Brokers contract id: decimal digits, at most twelve. */
export function isContractId(value: string): boolean {
  return /^\d{1,12}$/.test(value);
}

type AliasText = { source: string; aliasType: string; aliasValue: string };

/** A canonical symbol alias: a ticker, or a ticker and its exchange joined by `:`. */
function isSymbolAliasValue(value: string): boolean {
  const [symbol, exchange, ...rest] = value.split(":");
  return rest.length === 0 && isTickerSymbol(symbol) && (exchange === undefined || isExchangeCode(exchange));
}

/**
 * The aliases the importers write, by source: the canonical identifiers, a catalogue broker's own
 * ticker (Trading 212, the legacy CSV), and an Interactive Brokers contract id. Each value is
 * checked by its type's shape.
 */
const CANONICAL_ALIAS_VALUES: Record<string, (value: string) => boolean> = {
  symbol: isSymbolAliasValue,
  isin: isIsin,
  cusip: isCusip,
  figi: isValidFigi
};
const BROKER_ALIAS_VALUES: Record<string, (value: string) => boolean> = { symbol: isTickerSymbol };
const BROKER_ALIAS_VALUES_BY_SOURCE: Record<string, Record<string, (value: string) => boolean>> = {
  ibkr: { conid: isContractId }
};

/**
 * Why an alias may not reach the shared catalogue, or null when it may: its source must be
 * `canonical` or a catalogue broker, its type one that source's importers write, and its value of
 * that type's shape.
 */
export function aliasProblem(alias: AliasText): string | null {
  const label = `The alias ${alias.source.slice(0, 40)}/${alias.aliasType.slice(0, 40)}`;
  const rules =
    alias.source === "canonical"
      ? CANONICAL_ALIAS_VALUES
      : isCatalogueInstitution(alias.source)
        ? { ...BROKER_ALIAS_VALUES, ...BROKER_ALIAS_VALUES_BY_SOURCE[alias.source] }
        : null;
  if (!rules) return `${label} does not name the canonical identifiers or a catalogue broker`;
  const check = Object.hasOwn(rules, alias.aliasType) ? rules[alias.aliasType] : undefined;
  if (!check) return `${label} is not a kind of alias that source has`;
  if (!check(alias.aliasValue)) return `${label} has a value "${alias.aliasValue.slice(0, 40)}" not of its shape`;
  return null;
}

type IdentityText = {
  symbol?: string;
  isin?: string;
  cusip?: string;
  figi?: string;
  name?: string;
  exchange?: string;
  currency?: string;
  assetType?: string;
  aliases?: AliasText[];
};

/**
 * An identity with its text fields in the one form the catalogue looks up, attaches, and stores:
 * the symbol and name trimmed, the ISIN, CUSIP, and FIGI trimmed and upper-cased, and a field
 * that is empty after that absent. Every other field (exchange, currency, asset type, aliases) has
 * no normal form and is kept, and checked, exactly as given.
 */
export function normalizeInstrumentIdentity<T extends IdentityText>(identity: T): T {
  const text = (value: string | undefined) => value?.trim() || undefined;
  const code = (value: string | undefined) => value?.trim().toUpperCase() || undefined;
  const normalized: Record<string, unknown> = { ...identity };
  for (const [field, value] of [
    ["symbol", text(identity.symbol)],
    ["name", text(identity.name)],
    ["isin", code(identity.isin)],
    ["cusip", code(identity.cusip)],
    ["figi", code(identity.figi)]
  ] as const) {
    if (value === undefined) delete normalized[field];
    else normalized[field] = value;
  }
  return normalized as T;
}

/**
 * Checks every field of an instrument identity that can reach the shared catalogue: symbol, ISIN,
 * and name (`checkInstrumentText`), CUSIP and FIGI by shape and check digit, exchange, currency,
 * and asset type by their code shapes, and every alias that names the canonical identifiers or a
 * catalogue broker (`aliasProblem`). An alias of a broker outside the catalogue never reaches a
 * shared row (resolution drops it), so it is not checked here; a caller that must refuse it checks
 * `aliasProblem` itself.
 *
 * What is checked is the normalised identity (`normalizeInstrumentIdentity`), and that identity is
 * returned: the catalogue looks up, attaches, and stores exactly the text that passed, never the
 * text as given (a symbol or name with surrounding white space, a line break at the end of a name).
 */
export function checkInstrumentIdentity<T extends IdentityText>(input: T): { ok: true; identity: T } | { ok: false; reason: string } {
  const identity = normalizeInstrumentIdentity(input);
  const text = checkInstrumentText({ symbol: identity.symbol, isin: identity.isin, name: identity.name });
  if (!text.ok) return text;
  const cusip = identity.cusip;
  if (cusip !== undefined && !isCusip(cusip)) return { ok: false, reason: `The CUSIP "${cusip.slice(0, 40)}" is not a valid CUSIP (9 characters ending in a check digit that agrees)` };
  const figi = identity.figi;
  if (figi !== undefined && !isValidFigi(figi)) return { ok: false, reason: `The FIGI "${figi.slice(0, 40)}" is not a valid FIGI (12 characters ending in a check digit that agrees)` };
  if (identity.exchange !== undefined && identity.exchange !== "" && !isExchangeCode(identity.exchange)) {
    return { ok: false, reason: `The exchange "${identity.exchange.slice(0, 40)}" is not an exchange code (upper-case letters and digits)` };
  }
  if (identity.currency !== undefined && identity.currency !== "" && !isCurrencyCode(identity.currency)) {
    return { ok: false, reason: `The currency "${identity.currency.slice(0, 40)}" is not a currency code (three upper-case letters)` };
  }
  if (identity.assetType !== undefined && identity.assetType !== "" && !isAssetType(identity.assetType)) {
    return { ok: false, reason: `The asset type "${identity.assetType.slice(0, 40)}" is not an asset type (lower-case words)` };
  }
  for (const alias of identity.aliases ?? []) {
    if (alias.source !== "canonical" && !isCatalogueInstitution(alias.source)) continue;
    const problem = aliasProblem(alias);
    if (problem) return { ok: false, reason: problem };
  }
  return { ok: true, identity };
}
