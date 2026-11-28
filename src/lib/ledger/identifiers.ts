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
