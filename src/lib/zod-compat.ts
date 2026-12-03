/**
 * zod 3 behaviour that zod 4 changed, kept on purpose: every schema accepts and rejects exactly
 * what it did before the upgrade, so payloads, cookies, and files written then still read the
 * same. Use these in place of the zod 4 built-ins each one names.
 */
import { z } from "zod";

/**
 * zod 3's `z.number().int()`: any integer. zod 4's `.int()` also refuses integers beyond
 * `Number.MAX_SAFE_INTEGER`. Chain `.min()`, `.nonnegative()`, and so on as usual.
 */
export function zInteger() {
  return z.number().refine(Number.isInteger, { error: "Expected integer, received float" });
}

// zod 3's datetime pattern: a calendar date (leap years checked), then hours and minutes with
// optional seconds and any number of fractional digits. zod 4 requires the seconds.
const DATE = String.raw`((\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-((0[13578]|1[02])-(0[1-9]|[12]\d|3[01])|(0[469]|11)-(0[1-9]|[12]\d|30)|(02)-(0[1-9]|1\d|2[0-8])))`;
const TIME = String.raw`([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?`;
const DATETIME_UTC = new RegExp(`^${DATE}T${TIME}(Z)$`);
// With `offset`, zod 3 also took +HHMM and any two-digit hour; zod 4 takes only +HH:MM up to 23.
const DATETIME_OFFSET = new RegExp(String.raw`^${DATE}T${TIME}(Z|([+-]\d{2}:?\d{2}))$`);

/** zod 3's `z.string().datetime()` (UTC only) or `.datetime({ offset: true })`. */
export function zIsoDateTime(options: { offset?: boolean } = {}) {
  return z.string().regex(options.offset ? DATETIME_OFFSET : DATETIME_UTC, { error: "Invalid datetime" });
}

function parsesAsUrl(value: string): boolean {
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

/** zod 3's `z.string().url()`: whatever `new URL()` parses, returned as given (zod 4 trims it). */
export function zUrlString() {
  return z.string().refine(parsesAsUrl, { error: "Invalid url" });
}
