import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Decimal } from "@/lib/decimal";
import { installConsoleGuard, log, safeError, setLogSink, type LogLevel } from "@/lib/log";

// All values are synthetic. CANARY strings stand in for private data that must never appear.

const CANARY = "CANARY-synthetic-55501.25-ACC-0001";
// Ids shaped like the ones the system makes (a UUID from randomUUID or newRowId, a cuid).
const BATCH_ID = "0192f3a4-5b6c-7d8e-9f01-23456789abcd";
const USER_ID = "4b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d";
const CUID = "cm3x9k2p40000abcdefghijkl";

let lines: Array<{ line: string; level: LogLevel }>;
let restore: () => void;

beforeEach(() => {
  lines = [];
  restore = setLogSink((line, level) => lines.push({ line, level }));
});

afterEach(() => {
  restore();
  vi.unstubAllEnvs();
});

function records(): Array<Record<string, unknown>> {
  return lines.map(({ line }) => JSON.parse(line) as Record<string, unknown>);
}

function output(): string {
  return lines.map(({ line }) => line).join("\n");
}

/** Bypasses the compile-time field rules, as `any` in caller code would. */
const untyped = log as unknown as {
  event(name: unknown, fields?: unknown): void;
  error(name: unknown, fields?: unknown): void;
};

describe("log.event", () => {
  it("writes one JSON line with the event and allowed fields", () => {
    log.event("import.committed", {
      batchId: BATCH_ID,
      userId: USER_ID,
      status: "committed",
      rowCount: 42,
      durationMs: 12.5,
      payloadBytes: 2048,
      httpStatus: 201,
      dryRun: false,
      reason: null
    });
    expect(lines).toHaveLength(1);
    expect(lines[0].level).toBe("info");
    const [record] = records();
    expect(record).toMatchObject({
      level: "info",
      event: "import.committed",
      batchId: BATCH_ID,
      userId: USER_ID,
      status: "committed",
      rowCount: 42,
      durationMs: 12.5,
      payloadBytes: 2048,
      httpStatus: 201,
      dryRun: false,
      reason: null
    });
    expect(typeof record.ts).toBe("string");
    expect(record.logRejected).toBeUndefined();
    expect(lines[0].line).not.toContain("\n");
  });

  it("writes warn and error levels", () => {
    log.warn("market_data.stale", { listingCount: 3 });
    log.error("import.failed", { error: safeError(new Error(CANARY)) });
    expect(lines.map((l) => l.level)).toEqual(["warn", "error"]);
    expect(output()).not.toContain(CANARY);
  });

  it("allows an event with no fields", () => {
    log.event("cron.started");
    expect(records()[0]).toMatchObject({ event: "cron.started" });
  });

  it("refuses to serialise an Error, in any field", () => {
    const error = new Error(`Unique constraint failed on amount ${CANARY}`);
    untyped.event("import.failed", { error, cause: error, batchId: BATCH_ID });
    untyped.event("import.failed", error);
    const text = output();
    expect(text).not.toContain(CANARY);
    expect(text).not.toContain("Unique constraint");
    const [first, second] = records();
    expect(first).toMatchObject({ error: "[rejected]", cause: "[rejected]", batchId: BATCH_ID, logRejected: ["error", "cause"] });
    expect(second).toMatchObject({ logRejected: ["fields"] });
  });

  it("refuses free text, objects, Decimals, and numbers outside count, duration, and size keys", () => {
    untyped.event("ledger.read", {
      description: `Dividend from ${CANARY}`,
      amount: 55501.25,
      price: new Decimal("55501.25"),
      metadata: { note: CANARY },
      tags: ["a", "b"],
      accountId: `ACC 0001 ${CANARY}`,
      userId: { id: "u" },
      rowCount: Number.NaN,
      error: { class: "Fake", message: CANARY }
    });
    const text = output();
    expect(text).not.toContain(CANARY);
    expect(text).not.toContain("55501");
    expect(records()[0].logRejected).toEqual([
      "description",
      "amount",
      "price",
      "metadata",
      "tags",
      "accountId",
      "userId",
      "rowCount",
      "error"
    ]);
  });

  it("accepts ids only under the allow-listed keys and only shaped like the ids the system makes (review finding 6)", () => {
    log.event("import.committed", { userId: USER_ID, batchId: CUID, runId: null });
    expect(records()[0]).toMatchObject({ userId: USER_ID, batchId: CUID, runId: null });
    expect(records()[0].logRejected).toBeUndefined();

    untyped.event("import.row", {
      // A sealed transaction field whose name ends in "Id", a catalogue instrument id, an ISIN
      // under an id key, a date, a digit string, and short free text.
      externalId: "T212-ORDER-55501",
      instrumentId: CUID,
      accountId: "US0378331005",
      batchId: "2019-04-05",
      runId: "5550125",
      userId: "user_abc",
      id: USER_ID,
      sessionId: USER_ID.toUpperCase()
    });
    const record = records()[1];
    expect(record.logRejected).toEqual(["externalId", "instrumentId", "accountId", "batchId", "runId", "userId", "id", "sessionId"]);
    for (const value of ["T212-ORDER-55501", "US0378331005", "5550125", "user_abc", "2019-04-05"]) expect(output()).not.toContain(value);
  });

  it("refuses reserved, malformed, and non-camelCase keys and bad event names", () => {
    untyped.event("Import Failed!", { level: "debug", event: "x", ts: "y", "bad key": "z", [CANARY]: "v", ok: true });
    const [record] = records();
    expect(record.event).toBe("[rejected]");
    expect(record.level).toBe("info");
    expect(record.ok).toBe(true);
    expect(record.logRejected).toEqual(["event", "level", "event", "ts", "[key]", "[key]"]);
    expect(output()).not.toContain(CANARY);
  });

  it("never throws, even when a field getter or the sink throws", () => {
    const hostile = {
      get batchId(): string {
        throw new Error(CANARY);
      }
    };
    expect(() => untyped.event("import.failed", hostile)).not.toThrow();
    expect(output()).not.toContain(CANARY);
    setLogSink(() => {
      throw new Error("sink down");
    });
    expect(() => log.event("import.failed", { batchId: BATCH_ID })).not.toThrow();
    expect(() => log.debug(null, "import.detail", { a: 1 })).not.toThrow();
  });

  it("rejects disallowed fields at compile time", () => {
    const message: string = CANARY;
    const misuse = () => {
      // @ts-expect-error an Error is not a SafeError
      log.event("import.failed", { error: new Error("x") });
      // @ts-expect-error a plain string variable is not from a closed set
      log.event("import.failed", { status: message });
      // @ts-expect-error a Decimal is not a loggable value
      log.event("import.failed", { amount: new Decimal(1) });
      // @ts-expect-error numbers belong under count, duration, or size keys
      log.event("import.failed", { amount: 12.5 });
      // @ts-expect-error objects are not loggable
      log.event("import.failed", { batch: { id: "b" } });
      // @ts-expect-error reserved key
      log.event("import.failed", { level: "info" });
      // @ts-expect-error an event name needs a dot
      log.event("importfailed");
      // @ts-expect-error an event name must be a literal
      log.event(message);
      // @ts-expect-error a key ending in "Id" that is not on the allow-list is never loggable
      log.event("import.failed", { instrumentId: message });
      // @ts-expect-error not even a closed-set literal
      log.event("import.failed", { externalId: "synthetic" });
      // @ts-expect-error "id" alone is not an allow-listed key
      log.event("import.failed", { id: message });
    };
    // Allowed forms compile.
    const allowed = (id: string, count: number) => {
      log.event("import.failed", { batchId: id, rowCount: count, status: "failed", error: safeError(new Error("x")) });
    };
    expect(typeof misuse).toBe("function");
    expect(typeof allowed).toBe("function");
  });
});

describe("safeError", () => {
  it("keeps class, code, and first stack location, never the message", () => {
    const error = Object.assign(new TypeError(`Cannot read ${CANARY}`), { code: "P2002", meta: { target: CANARY } });
    const safe = safeError(error);
    expect(safe.class).toBe("TypeError");
    expect(safe.code).toBe("P2002");
    expect(safe.at).toMatch(/^src\/lib\/__tests__\/log\.test\.ts:\d+:\d+$/);
    expect(Object.keys(safe).sort()).toEqual(["at", "class", "code"]);
    expect(JSON.stringify(safe)).not.toContain(CANARY);
    expect(Object.isFrozen(safe)).toBe(true);
  });

  it("uses the subclass name and drops a code that is not a constant", () => {
    class ParserError extends Error {}
    const safe = safeError(Object.assign(new ParserError("x"), { code: `bad code ${CANARY}` }));
    expect(safe.class).toBe("ParserError");
    expect(safe.code).toBeUndefined();
    // A number could be a value (an amount, a quantity); only known string shapes are kept.
    expect(safeError(Object.assign(new Error("x"), { code: 404 })).code).toBeUndefined();
  });

  it("keeps an error code only in a known shape (review finding 6)", () => {
    const codeOf = (code: unknown) => safeError(Object.assign(new Error("x"), { code })).code;
    for (const code of ["P2002", "P1001", "ENOENT", "ECONNREFUSED", "ERR_INVALID_ARG_TYPE", "ERR_JWE_DECRYPTION_FAILED", "23505", "0A000", "P0001", "XX000", "COPY_MISMATCH", "SELF_CHECK_FAILED", "DECRYPT_FAILED"]) {
      expect(codeOf(code), code).toBe(code);
    }
    // A ticker, an ISIN, a currency, a date, an amount, a lower-case word, a long constant.
    for (const code of ["GOOGL", "AAPL", "US0378331005", "GBP", "EUR", "2026-11-28", "55501.25", "abc_def", "Error", "ENOTACODE", `A_${"B".repeat(40)}`, 5550125, 23505]) {
      expect(codeOf(code), String(code)).toBeUndefined();
    }
  });

  it("prefers an error's own name (it survives minification), but only an identifier on an Error", () => {
    class e extends Error {
      constructor() {
        super(CANARY);
        this.name = "VaultCryptoError";
      }
    }
    expect(safeError(new e()).class).toBe("VaultCryptoError");
    expect(safeError(Object.assign(new RangeError("x"), { name: `not an identifier ${CANARY}` })).class).toBe("RangeError");
    expect(safeError({ name: "LooksLikeAClass", message: CANARY }).class).toBe("Object");
  });

  it("is not fooled by a multi-line message that imitates a stack frame", () => {
    const error = new Error(`first line\n    at secret (/private/${CANARY}.ts:1:1)`);
    const safe = safeError(error);
    expect(safe.at).toMatch(/^src\/lib\/__tests__\/log\.test\.ts:\d+:\d+$/);
    expect(JSON.stringify(safe)).not.toContain(CANARY);
  });

  it("handles thrown non-errors and hostile errors", () => {
    expect(safeError(CANARY)).toEqual({ class: "NonError" });
    expect(safeError(undefined)).toEqual({ class: "NonError" });
    expect(safeError({ message: CANARY })).toEqual({ class: "Object" });
    const hostile = new Error("x");
    Object.defineProperty(hostile, "stack", {
      get() {
        throw new Error(CANARY);
      }
    });
    Object.defineProperty(hostile, "code", {
      get() {
        throw new Error(CANARY);
      }
    });
    expect(safeError(hostile)).toEqual({ class: "Error" });
    const noStack = new Error("x");
    noStack.stack = undefined;
    expect(safeError(noStack)).toEqual({ class: "Error" });
  });

  it("is the only object a log field accepts", () => {
    const real = safeError(new Error("x"));
    const forged = { ...real };
    untyped.event("import.failed", { error: real, causeError: forged });
    expect(records()[0]).toMatchObject({ error: { class: "Error" }, causeError: "[rejected]" });
  });
});

describe("log.debug", () => {
  it("writes unrestricted detail outside production", () => {
    vi.stubEnv("NODE_ENV", "development");
    log.debug(null, "valuation.detail", { amount: new Decimal("12.34"), at: new Date(Date.UTC(2024, 0, 1)), note: "free text" });
    const [record] = records();
    expect(record).toMatchObject({
      level: "debug",
      event: "valuation.detail",
      detail: { amount: "12.34", at: "2024-01-01T00:00:00.000Z", note: "free text" }
    });
  });

  it("writes in production only when the user's context has debug on", () => {
    vi.stubEnv("NODE_ENV", "production");
    log.debug({ userId: USER_ID, debug: false }, "valuation.detail", { note: CANARY });
    log.debug(null, "valuation.detail", { note: CANARY });
    log.debug({ userId: USER_ID }, "valuation.detail", { note: CANARY });
    expect(lines).toHaveLength(0);
    log.debug({ userId: USER_ID, debug: true }, "valuation.detail", { note: "user opted in" });
    expect(records()).toEqual([expect.objectContaining({ userId: USER_ID, detail: { note: "user opted in" } })]);
  });

  it("ignores every global debug environment variable in production", () => {
    vi.stubEnv("NODE_ENV", "production");
    for (const name of ["DEBUG", "LOG_LEVEL", "PORTFOLYTICS_DEBUG", "NEXT_PUBLIC_DEBUG", "VERBOSE", "PORTFOLYTICS_LOG_LEVEL"]) {
      vi.stubEnv(name, name === "LOG_LEVEL" || name === "PORTFOLYTICS_LOG_LEVEL" ? "debug" : "1");
    }
    vi.stubEnv("DEBUG", "*");
    log.debug(null, "valuation.detail", { note: CANARY });
    log.debug({ userId: USER_ID, debug: false }, "valuation.detail", { note: CANARY });
    expect(lines).toHaveLength(0);
  });

  it("reads no environment variable other than NODE_ENV", () => {
    const source = readFileSync(new URL("../log.ts", import.meta.url), "utf8");
    const names = new Set(Array.from(source.matchAll(/process\.env(?:\.([A-Za-z_]+)|\[)/g), (m) => m[1] ?? "[dynamic]"));
    expect([...names]).toEqual(["NODE_ENV"]);
  });

  it("never prints key bytes or the context itself", () => {
    vi.stubEnv("NODE_ENV", "production");
    const key = Buffer.from("00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff", "hex");
    const context = { userId: USER_ID, debug: true, keys: { payloadKey: key }, secret: CANARY };
    log.debug(context, "vault.detail", { key, nested: { bytes: new Uint8Array(key) } });
    const text = output();
    expect(text).not.toContain(key.toString("hex"));
    expect(text).not.toContain(key.toString("base64"));
    expect(text).not.toContain(CANARY);
    expect(records()[0]).toMatchObject({ userId: USER_ID, detail: { key: "[32 bytes]", nested: { bytes: "[32 bytes]" } } });
  });

  it("renders errors, cycles, bigints, and deep nesting safely", () => {
    vi.stubEnv("NODE_ENV", "test");
    const cycle: Record<string, unknown> = { name: "loop" };
    cycle.self = cycle;
    let deep: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 20; i += 1) deep = { next: deep };
    log.debug(null, "debug.shapes", { error: new RangeError("detail allowed in debug"), cycle, big: 10n, deep, nan: Number.NaN });
    const detail = records()[0].detail as Record<string, unknown>;
    expect(detail.error).toMatchObject({ class: "RangeError", message: "detail allowed in debug" });
    expect(detail.cycle).toEqual({ name: "loop", self: "[circular]" });
    expect(detail.big).toBe("10n");
    expect(detail.nan).toBe("NaN");
    expect(JSON.stringify(detail.deep)).toContain("[depth]");
  });

  it("truncates very large detail", () => {
    vi.stubEnv("NODE_ENV", "test");
    log.debug(null, "debug.large", { blob: "x".repeat(200_000) });
    expect(lines[0].line.length).toBeLessThan(70_000);
    expect(lines[0].line).toContain("[truncated]");
  });
});

describe("default sink", () => {
  it("writes info to stdout and errors to stderr as JSON lines", () => {
    restore();
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      log.event("sink.test", { status: "ok" });
      log.error("sink.test", { status: "failed" });
      expect(out).toHaveBeenCalledTimes(1);
      expect(err).toHaveBeenCalledTimes(1);
      expect(String(out.mock.calls[0][0])).toMatch(/^\{.*"event":"sink\.test".*\}\n$/);
    } finally {
      out.mockRestore();
      err.mockRestore();
      restore = setLogSink((line, level) => lines.push({ line, level }));
    }
  });
});

describe("installConsoleGuard", () => {
  function fakeConsole() {
    const calls: unknown[][] = [];
    const record = (...args: unknown[]) => void calls.push(args);
    return { calls, target: { log: record, info: record, debug: record, trace: record, warn: record, error: record } as unknown as Console };
  }

  it("in production turns every console call into a redacted line and never reads the arguments", () => {
    vi.stubEnv("NODE_ENV", "production");
    const { calls, target } = fakeConsole();
    const restoreConsole = installConsoleGuard(target);
    target.error("⨯ Error rendering", new RangeError(`Decimal ${CANARY}`), { digest: CANARY });
    target.log(`value ${CANARY}`);
    target.warn({ account: CANARY });
    expect(calls).toHaveLength(0);
    expect(output()).not.toContain(CANARY);
    expect(records()).toEqual([
      expect.objectContaining({ level: "error", event: "console.redacted", method: "error", argCount: 3, error: expect.objectContaining({ class: "RangeError" }) }),
      expect.objectContaining({ level: "info", event: "console.redacted", method: "log", argCount: 1, error: null }),
      expect.objectContaining({ level: "warn", event: "console.redacted", method: "warn", argCount: 1, error: null })
    ]);
    restoreConsole();
    target.log("restored");
    expect(calls).toEqual([["restored"]]);
  });

  it("covers every function-valued property of a real Console, dir and dirxml included (review finding 7)", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const { Writable } = await import("node:stream");
    const { Console } = await import("node:console");
    let written = "";
    const sinkStream = () => new Writable({ write(chunk: Buffer, _encoding, done) { written += chunk.toString(); done(); } });
    const target = new Console({ stdout: sinkStream(), stderr: sinkStream() });
    const restoreConsole = installConsoleGuard(target);
    const value = { account: CANARY };
    target.dir(value);
    target.dirxml(value);
    target.table([value]);
    target.group(CANARY);
    target.groupEnd();
    target.count(CANARY);
    target.time(CANARY);
    target.timeLog(CANARY, value);
    target.timeEnd(CANARY);
    target.assert(false, CANARY);
    target.assert(true, CANARY);
    target.trace(CANARY);
    expect(written).toBe("");
    expect(output()).not.toContain(CANARY);
    const methods = records().map((r) => r.method);
    expect(methods).toEqual(expect.arrayContaining(["dir", "dirxml", "table", "group", "count", "timeLog", "timeEnd", "assert", "trace"]));
    // A passing assertion prints nothing, so it writes no line either.
    expect(methods.filter((m) => m === "assert")).toHaveLength(1);
    restoreConsole();
    target.dir({ restored: true });
    expect(written).toContain("restored");
  });

  it("changes nothing outside production", () => {
    vi.stubEnv("NODE_ENV", "test");
    const { calls, target } = fakeConsole();
    installConsoleGuard(target)();
    target.error(CANARY);
    installConsoleGuard(target);
    target.error(CANARY);
    expect(calls).toEqual([[CANARY], [CANARY]]);
    expect(lines).toHaveLength(0);
  });
});
