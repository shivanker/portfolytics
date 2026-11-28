/**
 * The only logger in `src/` (`console.*` is linted out everywhere else). It is built so that
 * the easy way to log is the safe way: see `docs/PRIVACY_MODEL.md`, "Rules for code" rule 5
 * and "Debug mode".
 *
 * ## `log.event` / `log.warn` / `log.error`: always on, redacted by construction
 *
 * A line carries an event name and a flat set of fields. What a field may hold depends on its
 * key, checked both by the type system and again at run time:
 *
 *   an id key (`LOG_ID_KEYS`: userId, sessionId,   an id the system made: a UUID or a cuid
 *     runId, batchId, accountId, buildId,
 *     rawPayloadId)
 *   any other key ending in "Id"                  nothing: refused (an instrument id, an
 *                                                 external id, or a field named like an id
 *                                                 may hold a value or name a holding)
 *   key "count", "attempt", "httpStatus", or
 *     ending in "Count", "Ms", or "Bytes"          a finite number (counts, durations, sizes)
 *   key "error" or ending in "Error"              a `SafeError` from `safeError()`
 *   any other key                                 a boolean, or a string literal type (a
 *                                                 value from a closed set, such as a status)
 *                                                 matching [A-Za-z0-9_.:/-]{1,80}
 *
 *   Any field may also be null. Field keys are camelCase identifiers; "ts", "level", and
 *   "event" are reserved.
 *
 * A plain `string` variable does not type-check outside an id field, an `Error` or any other
 * object does not type-check anywhere, and a number is accepted only under a count,
 * duration, or size key. At run time, a field that breaks these rules (for example, through
 * `any`) is replaced by "[rejected]" and its key is listed under `logRejected`; the logger
 * never throws and never serialises the rejected value.
 *
 * `safeError(error)` keeps an error's class name, its `code` when it has one of the known
 * shapes (`errorCode` below: Prisma's P1234, Node's system codes and ERR_ constants, SQLSTATE,
 * and upper-snake constants such as the project's own), and the location of its first stack
 * frame. Never its message: Prisma, Decimal, and parser
 * errors embed values in their messages.
 *
 * ## `log.debug`: verbose, but only where allowed
 *
 * `log.debug(context, name, detail)` writes `detail` unrestricted (Decimals, Dates, and
 * errors with messages; `Buffer`s only as their length, never their bytes) when either:
 *
 *   - `NODE_ENV` is not "production" (development and tests), or
 *   - the request's context says this user turned debug on (`context.debug === true`;
 *     sign-in sets it from the user's time-boxed `debugUntil`).
 *
 * There is no global switch. This module reads no environment variable other than
 * `NODE_ENV`, so `DEBUG`, `LOG_LEVEL`, and similar have no effect, and Next.js inlines
 * `NODE_ENV` into a production build. The context is read for `debug` and `userId` only; it
 * is never serialised (the vault context also holds keys).
 *
 * ## Output
 *
 * One JSON object per line through a single sink. The default sink writes info and debug to
 * stdout and warn and error to stderr. Tests replace it with `setLogSink`.
 *
 * ## `installConsoleGuard`: nothing else reaches the logs in production
 *
 * Code outside `src/` still writes through `console`: Next.js prints an error that escapes a
 * page or route (message included), React and libraries print warnings. In production,
 * `src/instrumentation.ts` calls `installConsoleGuard()` at server start, which replaces every
 * function-valued property of the console (`dir`, `dirxml`, and `table` included) so that every
 * such call becomes one redacted line: the method, the number of arguments, and `safeError` of
 * the first error among them. Strings and objects are dropped unread. Outside production it
 * does nothing.
 */

import Decimal from "decimal.js";

// ---------------------------------------------------------------------------------------
// Sink
// ---------------------------------------------------------------------------------------

export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogSink = (line: string, level: LogLevel) => void;

// The console as it was when this module loaded, before `installConsoleGuard` replaced it.
const originalConsoleError = console.error.bind(console);
const originalConsoleLog = console.log.bind(console);

const defaultSink: LogSink = (line, level) => {
  const stream = typeof process !== "undefined" ? (level === "warn" || level === "error" ? process.stderr : process.stdout) : undefined;
  if (stream && typeof stream.write === "function") {
    stream.write(`${line}\n`);
  } else if (level === "warn" || level === "error") {
    // Runtimes without process streams (Edge).
    originalConsoleError(line);
  } else {
    originalConsoleLog(line);
  }
};

let sink: LogSink = defaultSink;

/** Replaces the sink (for tests). Returns a function that restores the previous one. */
export function setLogSink(next: LogSink): () => void {
  const previous = sink;
  sink = next;
  return () => {
    sink = previous;
  };
}

function emit(level: LogLevel, record: Record<string, unknown>): void {
  let line: string;
  try {
    line = JSON.stringify(record);
  } catch {
    line = JSON.stringify({ ts: record.ts, level, event: record.event, logRejected: ["*"] });
  }
  try {
    sink(line, level);
  } catch {
    // Logging must never break the caller.
  }
}

function isProduction(): boolean {
  return process.env.NODE_ENV === "production";
}

// ---------------------------------------------------------------------------------------
// SafeError
// ---------------------------------------------------------------------------------------

declare const safeErrorBrand: unique symbol;

/** The only form of an error a production log line may carry. Made by `safeError()`. */
export interface SafeError {
  /** The error's class name, e.g. "PrismaClientKnownRequestError", or "NonError". */
  readonly class: string;
  /** The error's `code` property, when it is a short constant such as "P2002" or "ENOENT". */
  readonly code?: string;
  /** File, line, and column of the first stack frame, e.g. "src/lib/ledger/ingestion.ts:120:11". */
  readonly at?: string;
  readonly [safeErrorBrand]: true;
}

const safeErrors = new WeakSet<object>();

const CLASS_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
/**
 * The shapes an error `code` may have to be logged. Anything else (a free string, a number, a
 * ticker, an ISIN, a currency) is dropped, because an error object could carry a value there.
 *
 *   P1234                      Prisma
 *   ERR_SOMETHING, A_B_C       Node's ERR_ constants, jose's, and the project's upper-snake
 *                              codes (at least one underscore, so a bare ticker never matches)
 *   ENOENT and the like        Node's system error codes, from a fixed list
 *   23505, 0A000, P0001, XX000 SQLSTATE: a known class (two characters), then three more
 */
const CODE_PATTERNS: readonly RegExp[] = [
  /^P\d{4}$/,
  /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/,
  /^(?:[0-9][0-9A-Z]|F0|HV|P0|XX)[0-9A-Z]{3}$/
];
const NODE_SYSTEM_CODES: ReadonlySet<string> = new Set([
  "EACCES", "EADDRINUSE", "EADDRNOTAVAIL", "EAGAIN", "EBADF", "EBUSY", "ECANCELED", "ECONNABORTED", "ECONNREFUSED",
  "ECONNRESET", "EEXIST", "EHOSTUNREACH", "EINVAL", "EIO", "EISDIR", "EMFILE", "ENAMETOOLONG", "ENETDOWN", "ENETUNREACH",
  "ENFILE", "ENOBUFS", "ENOENT", "ENOMEM", "ENOSPC", "ENOTCONN", "ENOTDIR", "ENOTEMPTY", "ENOTFOUND", "ENOTSUP", "EPERM",
  "EPIPE", "EPROTO", "ERANGE", "EROFS", "ESHUTDOWN", "ESRCH", "ETIMEDOUT", "EXDEV"
]);
const CODE_MAX_LENGTH = 40;
const FRAME_PATTERN = /^\s+at\s+(?:.*?\(([^()]+)\)|([^\s()]+))\s*$/;
const LOCATION_PATTERN = /^(.*?):(\d+):(\d+)$/;

function guarded<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch {
    return undefined;
  }
}

/**
 * The error's class: for an `Error`, its `name` when that is an identifier other than "Error"
 * (the project's and Prisma's errors set it, and it survives minification in a production
 * build, where constructor names do not); otherwise its constructor's name.
 */
function errorClass(error: object): string {
  if (error instanceof Error) {
    const own = guarded(() => error.name);
    if (typeof own === "string" && own !== "Error" && CLASS_PATTERN.test(own)) return own;
  }
  const name = guarded(() => (error as { constructor?: { name?: unknown } }).constructor?.name);
  return typeof name === "string" && CLASS_PATTERN.test(name) ? name : "Error";
}

/** The error's `code`, only when it has one of the known shapes (`CODE_PATTERNS`). */
function errorCode(error: object): string | undefined {
  const code = guarded(() => (error as { code?: unknown }).code);
  if (typeof code !== "string" || code.length === 0 || code.length > CODE_MAX_LENGTH) return undefined;
  if (NODE_SYSTEM_CODES.has(code)) return code;
  return CODE_PATTERNS.some((pattern) => pattern.test(code)) ? code : undefined;
}

function relativeLocation(file: string): string {
  let path = file.replace(/^file:\/\//, "");
  const cwd = guarded(() => process.cwd());
  if (cwd && path.startsWith(`${cwd}/`)) path = path.slice(cwd.length + 1);
  return path.replace(/[^A-Za-z0-9_./@:-]/g, "_").slice(-160);
}

/**
 * The first stack frame's location. The stack starts with `${name}: ${message}`, and the
 * message may span lines (and could even contain text shaped like a frame), so those header
 * lines are skipped by count before any frame is read.
 */
function firstFrame(error: Error): string | undefined {
  const stack = guarded(() => error.stack);
  if (typeof stack !== "string") return undefined;
  const header = guarded(() => {
    const name = String(error.name);
    const message = String(error.message);
    return message ? `${name}: ${message}` : name;
  });
  const lines = stack.split("\n");
  const skip = header !== undefined && stack.startsWith(header) ? header.split("\n").length : 1;
  for (const line of lines.slice(skip)) {
    const frame = FRAME_PATTERN.exec(line);
    if (!frame) continue;
    const location = LOCATION_PATTERN.exec(frame[1] ?? frame[2] ?? "");
    if (!location) return undefined;
    return `${relativeLocation(location[1])}:${location[2]}:${location[3]}`;
  }
  return undefined;
}

/**
 * Projects anything thrown to its class name, constant `code`, and first stack location.
 * Never includes `message`, `cause`, or any other property.
 */
export function safeError(error: unknown): SafeError {
  const out: { class: string; code?: string; at?: string } = { class: "NonError" };
  if (typeof error === "object" && error !== null) {
    out.class = errorClass(error);
    const code = errorCode(error);
    if (code !== undefined) out.code = code;
    if (error instanceof Error) {
      const at = firstFrame(error);
      if (at !== undefined) out.at = at;
    }
  }
  const frozen = Object.freeze(out) as SafeError;
  safeErrors.add(frozen);
  return frozen;
}

// ---------------------------------------------------------------------------------------
// Field rules
// ---------------------------------------------------------------------------------------

/**
 * The keys that may carry an id: each names a row id the system generated (a UUID or a cuid),
 * which resolves to nothing outside the database. Catalogue instrument ids are deliberately
 * absent: one resolves to a name through the shared catalogue, so next to a `userId` it names a
 * holding (docs/PRIVACY_MODEL.md "Rules for code" rule 3).
 */
export const LOG_ID_KEYS = ["userId", "sessionId", "runId", "batchId", "accountId", "buildId", "rawPayloadId"] as const;
type IdKey = (typeof LOG_ID_KEYS)[number];
/** Any other key shaped like an id: refused, whatever its value. */
type OtherIdKey = "id" | `${string}Id`;
type NumericKey = "count" | "attempt" | "httpStatus" | `${string}Count` | `${string}Ms` | `${string}Bytes`;
type ErrorKey = "error" | `${string}Error`;
type ReservedKey = "ts" | "level" | "event" | "logRejected";

/** A string literal type, but not `string` itself. */
type ClosedSetString<V> = V extends string ? (string extends V ? never : V) : never;

type AllowedField<K, V> = K extends ReservedKey
  ? never
  : K extends IdKey
    ? string | null
    : K extends OtherIdKey
      ? never
      : K extends NumericKey
        ? number | null
        : K extends ErrorKey
          ? SafeError | null
          : V extends null
            ? null
            : V extends boolean
              ? boolean
              : ClosedSetString<V>;

/** Fields `F` checked key by key; a disallowed field's type becomes `never`. */
export type LogFields<F> = { readonly [K in keyof F]: AllowedField<K, F[K]> };

/** An event name literal of the form "area.action", e.g. "import.committed". */
export type EventName<N extends string> = string extends N ? never : N extends `${string}.${string}` ? N : never;

const EVENT_PATTERN = /^[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+$/;
const KEY_PATTERN = /^[a-z][A-Za-z0-9]{0,47}$/;
/** A UUID (any version, lower case as `randomUUID` and `newRowId` write it) or a cuid. */
const ID_VALUE_PATTERN = /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|c[a-z0-9]{24})$/;
const ID_KEYS: ReadonlySet<string> = new Set<string>(LOG_ID_KEYS);
const CLOSED_SET_VALUE_PATTERN = /^[A-Za-z0-9_.:/-]{1,80}$/;
const RESERVED_KEYS: ReadonlySet<string> = new Set<ReservedKey>(["ts", "level", "event", "logRejected"]);
const NUMERIC_EXACT_KEYS: ReadonlySet<string> = new Set(["count", "attempt", "httpStatus"]);
const REJECTED = "[rejected]";

function fieldKind(key: string): "id" | "refused" | "number" | "error" | "value" {
  if (ID_KEYS.has(key)) return "id";
  if (key === "id" || key.endsWith("Id")) return "refused";
  if (NUMERIC_EXACT_KEYS.has(key) || key.endsWith("Count") || key.endsWith("Ms") || key.endsWith("Bytes")) return "number";
  if (key === "error" || key.endsWith("Error")) return "error";
  return "value";
}

function acceptField(key: string, value: unknown): boolean {
  if (value === null) return true;
  switch (fieldKind(key)) {
    case "id":
      return typeof value === "string" && ID_VALUE_PATTERN.test(value);
    case "refused":
      return false;
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "error":
      return typeof value === "object" && safeErrors.has(value);
    case "value":
      return typeof value === "boolean" || (typeof value === "string" && CLOSED_SET_VALUE_PATTERN.test(value));
  }
}

function eventRecord(level: LogLevel, name: string, fields: unknown): Record<string, unknown> {
  const record: Record<string, unknown> = { ts: new Date().toISOString(), level };
  const rejected: string[] = [];
  record.event = typeof name === "string" && EVENT_PATTERN.test(name) ? name : REJECTED;
  if (record.event === REJECTED) rejected.push("event");
  if (fields !== undefined && fields !== null) {
    if (typeof fields !== "object" || Array.isArray(fields) || fields instanceof Error) {
      rejected.push("fields");
    } else {
      for (const key of Object.keys(fields)) {
        if (!KEY_PATTERN.test(key) || RESERVED_KEYS.has(key)) {
          rejected.push(KEY_PATTERN.test(key) ? key : "[key]");
          continue;
        }
        const value = guarded(() => (fields as Record<string, unknown>)[key]);
        if (value === undefined) continue;
        if (acceptField(key, value)) {
          record[key] = value;
        } else {
          record[key] = REJECTED;
          rejected.push(key);
        }
      }
    }
  }
  if (rejected.length > 0) record.logRejected = rejected;
  return record;
}

// ---------------------------------------------------------------------------------------
// Debug detail
// ---------------------------------------------------------------------------------------

/** The part of a request context `log.debug` reads. The vault context satisfies it. */
export interface DebugContext {
  readonly userId?: string;
  readonly debug?: boolean;
}

const DEBUG_MAX_DEPTH = 8;
const DEBUG_MAX_CHARS = 64 * 1024;

function debugValue(value: unknown, depth: number, ancestors: Set<object>): unknown {
  switch (typeof value) {
    case "string":
    case "boolean":
      return value;
    case "number":
      return Number.isFinite(value) ? value : String(value);
    case "bigint":
      return `${value.toString()}n`;
    case "undefined":
      return null;
    case "function":
    case "symbol":
      return `[${typeof value}]`;
  }
  if (value === null) return null;
  const object = value as object;
  if (object instanceof Uint8Array) return `[${object.byteLength} bytes]`;
  if (object instanceof ArrayBuffer) return `[${object.byteLength} bytes]`;
  if (object instanceof Date) return Number.isNaN(object.getTime()) ? "Invalid Date" : object.toISOString();
  if (guarded(() => (object as { [Symbol.toStringTag]?: unknown })[Symbol.toStringTag]) === "KeyObject" ||
      guarded(() => object.constructor?.name) === "KeyObject") {
    return "[KeyObject]";
  }
  if (Decimal.isDecimal(object)) return guarded(() => (object as Decimal).toString()) ?? "[Decimal]";
  if (depth >= DEBUG_MAX_DEPTH) return "[depth]";
  if (ancestors.has(object)) return "[circular]";
  ancestors.add(object);
  try {
    if (object instanceof Error) {
      return {
        class: errorClass(object),
        code: errorCode(object),
        message: guarded(() => String(object.message)),
        stack: guarded(() => object.stack)
      };
    }
    if (Array.isArray(object)) return object.map((item) => debugValue(item, depth + 1, ancestors));
    if (object instanceof Map) {
      return Array.from(object.entries(), ([k, v]) => [debugValue(k, depth + 1, ancestors), debugValue(v, depth + 1, ancestors)]);
    }
    if (object instanceof Set) return Array.from(object.values(), (v) => debugValue(v, depth + 1, ancestors));
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(object)) {
      Object.defineProperty(out, key, {
        value: debugValue(guarded(() => (object as Record<string, unknown>)[key]), depth + 1, ancestors),
        enumerable: true
      });
    }
    return out;
  } finally {
    ancestors.delete(object);
  }
}

// ---------------------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------------------

function writeEvent(level: Exclude<LogLevel, "debug">, name: string, fields: unknown): void {
  try {
    emit(level, eventRecord(level, name, fields));
  } catch {
    // Logging must never break the caller.
  }
}

/** Console methods whose output goes to stderr, logged at error or warn level. */
const CONSOLE_LEVELS: Readonly<Record<string, Exclude<LogLevel, "debug">>> = {
  error: "error",
  trace: "error",
  assert: "error",
  warn: "warn"
};
/** Methods that print nothing: replaced with a no-op, so they write no line either. */
const SILENT_CONSOLE_METHODS: ReadonlySet<string> = new Set(["time", "groupEnd", "countReset", "profile", "profileEnd", "timeStamp"]);
/** Function-valued properties that are not printing methods. */
const NOT_CONSOLE_METHODS: ReadonlySet<string> = new Set(["Console", "constructor"]);

/** Every string-keyed function on the console and its prototypes (not Object.prototype's). */
function consoleMethodNames(target: Console): string[] {
  const names = new Set<string>();
  for (let object: object | null = target; object !== null && object !== Object.prototype; object = Object.getPrototypeOf(object)) {
    for (const name of Object.getOwnPropertyNames(object)) {
      if (NOT_CONSOLE_METHODS.has(name)) continue;
      const value = guarded(() => (target as unknown as Record<string, unknown>)[name]);
      if (typeof value === "function") names.add(name);
    }
  }
  return [...names];
}

/**
 * In production, replaces every function-valued property of the console (log, info, debug,
 * warn, error, trace, dir, dirxml, table, assert, group, count, timeLog, timeEnd, and any
 * other the runtime adds) so anything written through `console` (by Next.js, React, Prisma,
 * or any other library) becomes one redacted line: `console.redacted` with the method, the
 * argument count, and `safeError` of the first error argument. Strings and other objects are
 * never read. A passing `assert` and the methods that print nothing write no line. Returns a
 * function that restores the console. Outside production it changes nothing.
 *
 * Not covered (docs/PRIVACY_MODEL.md "Rules for code" rule 5): a module that captured a console
 * method before this ran, direct `process.stdout.write`, worker threads and the Edge runtime
 * (the application uses neither), and the hosting platform's own logging.
 */
export function installConsoleGuard(target: Console = console): () => void {
  if (!isProduction()) return () => undefined;
  const writable = target as unknown as Record<string, unknown>;
  const originals = new Map<string, { own: boolean; value: unknown }>();
  for (const method of consoleMethodNames(target)) {
    originals.set(method, { own: Object.prototype.hasOwnProperty.call(target, method), value: writable[method] });
    const level = CONSOLE_LEVELS[method] ?? "info";
    const replacement = SILENT_CONSOLE_METHODS.has(method)
      ? () => undefined
      : (...args: unknown[]) => {
          if (method === "assert" && args[0]) return;
          const firstError = args.find((arg) => arg instanceof Error);
          writeEvent(level, "console.redacted", {
            method,
            argCount: args.length,
            error: firstError === undefined ? null : safeError(firstError)
          });
        };
    try {
      writable[method] = replacement;
    } catch {
      // A non-writable property; nothing the application uses.
    }
  }
  return () => {
    for (const [method, original] of originals) {
      try {
        if (original.own) writable[method] = original.value;
        else delete writable[method];
      } catch {
        // As above.
      }
    }
  };
}

export const log = Object.freeze({
  /** An always-on info line. See the file header for what fields may hold. */
  event<const N extends string, const F extends Record<string, unknown> = Record<never, never>>(
    name: EventName<N>,
    fields?: F & LogFields<F>
  ): void {
    writeEvent("info", name, fields);
  },

  /** As `event`, at warn level (stderr). */
  warn<const N extends string, const F extends Record<string, unknown> = Record<never, never>>(
    name: EventName<N>,
    fields?: F & LogFields<F>
  ): void {
    writeEvent("warn", name, fields);
  },

  /** As `event`, at error level (stderr). Pass the caught error as `error: safeError(e)`. */
  error<const N extends string, const F extends Record<string, unknown> = Record<never, never>>(
    name: EventName<N>,
    fields?: F & LogFields<F>
  ): void {
    writeEvent("error", name, fields);
  },

  /**
   * Verbose detail, written only outside production or when this user's context has debug
   * on. `context` may be null outside a request (then only non-production writes).
   */
  debug<const N extends string>(context: DebugContext | null, name: EventName<N>, detail?: unknown): void {
    try {
      const userDebug = context?.debug === true;
      if (!userDebug && isProduction()) return;
      const record: Record<string, unknown> = { ts: new Date().toISOString(), level: "debug" };
      record.event = typeof name === "string" && EVENT_PATTERN.test(name) ? name : REJECTED;
      const userId = context?.userId;
      if (typeof userId === "string" && ID_VALUE_PATTERN.test(userId)) record.userId = userId;
      if (detail !== undefined) {
        let rendered = JSON.stringify(debugValue(detail, 0, new Set()));
        if (rendered.length > DEBUG_MAX_CHARS) rendered = JSON.stringify(`${rendered.slice(0, DEBUG_MAX_CHARS)}[truncated]`);
        record.detail = JSON.parse(rendered) as unknown;
      }
      emit("debug", record);
    } catch {
      // Logging must never break the caller.
    }
  }
});
