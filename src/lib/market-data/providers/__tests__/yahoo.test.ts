import { describe, expect, it } from "vitest";
import { RateLimiter, type HttpPolicy } from "@/lib/market-data/http";
import { createYahooProvider, parseYahooChart, parseYahooSearch, SEARCH_MAX_BODY_BYTES, yahooChartUrl } from "@/lib/market-data/providers/yahoo";
import { fakeFetch, fixture, rawExchange, virtualClock } from "../../__tests__/fixture-helpers";

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
const NO_WAIT: HttpPolicy = { timeoutMs: 1_000, retryDelaysMs: [], rateLimitDelaysMs: [], jitterMs: 0 };

function provider(responses: Parameters<typeof fakeFetch>[0], now = new Date("2026-11-21T12:00:00Z"), policy = NO_WAIT) {
  const fetch = fakeFetch(responses);
  const clock = virtualClock();
  const yahoo = createYahooProvider({
    baseUrl: "https://query1.finance.yahoo.com",
    userAgent: UA,
    fetchImpl: fetch.impl,
    limiter: new RateLimiter(0, clock),
    policy,
    clock,
    now: () => now
  });
  return { yahoo, calls: fetch.calls, clock };
}

describe("Yahoo chart adapter", () => {
  it("requests the chart API with the browser headers and no cookies", async () => {
    const { yahoo, calls } = provider([{ status: 200, body: fixture("yahoo/NVDA-2024-06.json") }]);
    await yahoo.fetchDaily("NVDA", { from: "2024-05-31", to: "2024-06-14" });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(yahooChartUrl("https://query1.finance.yahoo.com", "NVDA", { from: "2024-05-31", to: "2024-06-14" }));
    expect(calls[0].url).toBe(
      "https://query1.finance.yahoo.com/v8/finance/chart/NVDA?period1=1717027200&period2=1718496000&interval=1d&events=split&includeAdjustedClose=false"
    );
    const headers = calls[0].init?.headers as Record<string, string>;
    expect(headers["User-Agent"]).toBe(UA);
    expect(headers.Accept).toBe("application/json");
    expect(headers["Accept-Language"]).toBe("en-GB,en;q=0.9");
    expect(Object.keys(headers).map((key) => key.toLowerCase())).not.toContain("cookie");
  });

  it("encodes symbols in the path", () => {
    expect(yahooChartUrl("https://h/", "^GSPC", { from: "2024-01-02", to: "2024-01-03" })).toContain("/v8/finance/chart/%5EGSPC?");
  });

  it("parses exact decimals, exchange-zone session dates, and split events", async () => {
    const { yahoo } = provider([{ status: 200, body: fixture("yahoo/NVDA-2024-06.json") }]);
    const result = await yahoo.fetchDaily("NVDA", { from: "2024-05-31", to: "2024-06-14" });
    expect(result.kind).toBe("ok");
    if (result.kind !== "ok") return;
    expect(result.meta).toMatchObject({ currencyRaw: "USD", exchangeName: "NMS", exchangeTimezone: "America/New_York", instrumentType: "EQUITY", firstTradeDate: "1999-01-22" });
    expect(result.bars.map((bar) => bar.date)).toEqual([
      "2024-05-31", "2024-06-03", "2024-06-04", "2024-06-05", "2024-06-06", "2024-06-07",
      "2024-06-10", "2024-06-11", "2024-06-12", "2024-06-13", "2024-06-14"
    ]);
    // Float32 noise stripped: 120.99800109863281 → 120.998, 115.0 → 115.
    expect(result.bars[4]).toEqual({ date: "2024-06-06", adjustedClose: "120.998", adjustedLow: "118.32", adjustedHigh: "125.587" });
    expect(result.bars[1].adjustedClose).toBe("115");
    expect(result.bars[0].adjustedClose).toBe("109.633");
    expect(result.splits).toEqual([{ exDate: "2024-06-10", numerator: "10", denominator: "1" }]);
  });

  it("reads a close or a split part its numeric(24,10) column cannot hold as malformed, and keeps the rest", () => {
    const range = { from: "2024-05-31", to: "2024-06-14" };
    const now = new Date("2026-11-21T12:00:00Z");
    const plain = parseYahooChart(fixture("yahoo/NVDA-2024-06.json"), "NVDA", range, now, rawExchange(null));
    const body = JSON.parse(fixture("yahoo/NVDA-2024-06.json"));
    const result = body.chart.result[0];
    const closes = result.indicators.quote[0].close as number[];
    // Fourteen integer digits fit; 1e14 does not, nor a value that rounds to it at seven significant digits.
    closes[1] = 1e14; // 2024-06-03
    closes[2] = 99999996000000; // 2024-06-04
    closes[3] = 99999990000000; // 2024-06-05: fits
    const at = (date: string) => Math.floor(Date.parse(`${date}T13:30:00Z`) / 1_000);
    result.events.splits[at("2024-06-12")] = { date: at("2024-06-12"), numerator: 1e14, denominator: 1 };
    result.events.splits[at("2024-06-13")] = { date: at("2024-06-13"), numerator: 2, denominator: "1.00000000001" };
    const parsed = parseYahooChart(JSON.stringify(body), "NVDA", range, now, rawExchange(null));
    if (plain.kind !== "ok" || parsed.kind !== "ok") throw new Error("expected ok");
    expect(parsed.bars.map((bar) => bar.date)).toEqual(plain.bars.map((bar) => bar.date).filter((date) => date !== "2024-06-03" && date !== "2024-06-04"));
    expect(parsed.bars.find((bar) => bar.date === "2024-06-05")?.adjustedClose).toBe("99999990000000");
    expect(parsed.skipped?.nullCloses).toBe((plain.skipped?.nullCloses ?? 0) + 2);
    expect(parsed.splits).toEqual([{ exDate: "2024-06-10", numerator: "10", denominator: "1" }]);
  });

  it("dates London and Paris sessions in their own zones and normalises nothing itself", async () => {
    const { yahoo } = provider([
      { status: 200, body: fixture("yahoo/IITU.L-GBp.json") },
      { status: 200, body: fixture("yahoo/MGT.PA-EUR.json") },
      { status: 200, body: fixture("yahoo/USD-quoted-LSE.json") }
    ]);
    const iitu = await yahoo.fetchDaily("IITU.L", { from: "2026-11-02", to: "2026-11-21" });
    const mgt = await yahoo.fetchDaily("MGT.PA", { from: "2026-11-02", to: "2026-11-21" });
    const xdwh = await yahoo.fetchDaily("XDWH.L", { from: "2026-11-02", to: "2026-11-21" });
    if (iitu.kind !== "ok" || mgt.kind !== "ok" || xdwh.kind !== "ok") throw new Error("expected ok");
    expect(iitu.meta.currencyRaw).toBe("GBp");
    expect(iitu.bars[0].date).toBe("2026-11-02");
    expect(iitu.bars.at(-2)).toMatchObject({ date: "2026-11-19", adjustedClose: "3517" });
    expect(mgt.meta).toMatchObject({ currencyRaw: "EUR", exchangeTimezone: "Europe/Paris" });
    expect(mgt.bars.at(-2)).toMatchObject({ date: "2026-11-19", adjustedClose: "105.51" });
    expect(xdwh.meta.currencyRaw).toBe("USD");
    expect(xdwh.bars.at(-2)?.adjustedClose).toBe("65.32");
    // Each response's 2026-11-20 close is null; the settled session takes the quote price.
    expect(iitu.bars.at(-1)).toMatchObject({ date: "2026-11-20", adjustedClose: "3273" });
    expect(mgt.bars.at(-1)).toMatchObject({ date: "2026-11-20", adjustedClose: "100.52" });
    expect(xdwh.bars.at(-1)).toMatchObject({ date: "2026-11-20", adjustedClose: "65.56" });
  });

  it("fills a settled session's null close from the quote price and skips other null closes", async () => {
    // The London session of 2026-11-20 ended at 16:30; its daily close is still null in the
    // response, while the quote carries the session's last regular price (3273 at 16:35).
    const settled = provider([
      { status: 200, body: fixture("yahoo/IITU.L-GBp.json") },
      { status: 200, body: fixture("yahoo/EXAS-null-currency.json") }
    ]);
    const iitu = await settled.yahoo.fetchDaily("IITU.L", { from: "2026-11-02", to: "2026-11-21" });
    const exas = await settled.yahoo.fetchDaily("EXAS", { from: "2026-11-01", to: "2026-11-21" });
    if (iitu.kind !== "ok" || exas.kind !== "ok") throw new Error("expected ok");
    expect(iitu.skipped).toMatchObject({ nullCloses: 0, filledFromQuote: "2026-11-20" });
    expect(iitu.bars.at(-1)).toMatchObject({ date: "2026-11-20", adjustedClose: "3273" });

    // Inside the settle window the bar stays out, as any other null close does.
    const early = provider([{ status: 200, body: fixture("yahoo/IITU.L-GBp.json") }], new Date("2026-11-20T16:40:00Z"));
    const unsettled = await early.yahoo.fetchDaily("IITU.L", { from: "2026-11-02", to: "2026-11-21" });
    if (unsettled.kind !== "ok") throw new Error("expected ok");
    expect(unsettled.skipped).toMatchObject({ nullCloses: 1, filledFromQuote: null });
    expect(unsettled.bars.map((bar) => bar.date)).not.toContain("2026-11-20");

    // A range that ends before the session never receives the quote price.
    const older = provider([{ status: 200, body: fixture("yahoo/IITU.L-GBp.json") }]);
    const clipped = await older.yahoo.fetchDaily("IITU.L", { from: "2026-11-02", to: "2026-11-19" });
    if (clipped.kind !== "ok") throw new Error("expected ok");
    expect(clipped.bars.at(-1)?.date).toBe("2026-11-19");
    expect(clipped.skipped?.filledFromQuote).toBeNull();

    // A listing that stopped trading has no quote for the session: nothing is filled.
    expect(exas.skipped?.filledFromQuote).toBeNull();
    expect(exas.meta.currencyRaw).toBeNull();
    // Every bar from 2026-11-10 is null in this response (the listing stopped trading).
    expect(exas.skipped?.nullCloses).toBe(9);
    expect(exas.bars).toEqual([]);
  });

  it("drops the current session's bar until 20 minutes after the close", async () => {
    // The session runs 08:00–16:30 London on 2026-11-20.
    const during = provider([{ status: 200, body: fixture("yahoo/intraday-current-session.json") }], new Date("2026-11-20T15:00:00Z"));
    const early = await during.yahoo.fetchDaily("IITU.L", { from: "2026-11-02", to: "2026-11-21" });
    if (early.kind !== "ok") throw new Error("expected ok");
    expect(early.bars.at(-1)?.date).toBe("2026-11-19");
    expect(early.skipped?.currentSession).toBe("2026-11-20");

    const justAfter = provider([{ status: 200, body: fixture("yahoo/intraday-current-session.json") }], new Date("2026-11-20T16:45:00Z"));
    const stillEarly = await justAfter.yahoo.fetchDaily("IITU.L", { from: "2026-11-02", to: "2026-11-21" });
    if (stillEarly.kind !== "ok") throw new Error("expected ok");
    expect(stillEarly.bars.at(-1)?.date).toBe("2026-11-19");

    const settled = provider([{ status: 200, body: fixture("yahoo/intraday-current-session.json") }], new Date("2026-11-20T16:51:00Z"));
    const late = await settled.yahoo.fetchDaily("IITU.L", { from: "2026-11-02", to: "2026-11-21" });
    if (late.kind !== "ok") throw new Error("expected ok");
    expect(late.bars.at(-1)).toMatchObject({ date: "2026-11-20", adjustedClose: "3273" });
    expect(late.skipped?.currentSession).toBeNull();
  });

  it("keeps no bar for a session it cannot establish as finished when the answer names no trading period (WP30 review)", async () => {
    // The same London answer without its trading period: today's 08:00 bar is the session in progress.
    const noPeriod = JSON.parse(fixture("yahoo/intraday-current-session.json"));
    delete noPeriod.chart.result[0].meta.currentTradingPeriod;
    const fetchAt = async (body: unknown, now: string) => {
      const { yahoo } = provider([{ status: 200, body: JSON.stringify(body) }], new Date(now));
      const result = await yahoo.fetchDaily("IITU.L", { from: "2026-11-02", to: "2026-11-21" });
      if (result.kind !== "ok") throw new Error("expected ok");
      return result;
    };
    // With the exchange's zone: kept only once its local date, less the settle time, has passed and
    // its own instant (08:00) is a day and the settle time old: no session is longer than a day.
    for (const [now, last] of [
      ["2026-11-20T15:00:00Z", "2026-11-19"],
      ["2026-11-21T00:20:00Z", "2026-11-19"],
      ["2026-11-21T08:19:59Z", "2026-11-19"],
      ["2026-11-21T08:20:00Z", "2026-11-20"]
    ] as const) {
      const result = await fetchAt(noPeriod, now);
      expect([now, result.bars.at(-1)?.date]).toEqual([now, last]);
      expect(result.skipped?.currentSession).toBe(last === "2026-11-19" ? "2026-11-20" : null);
    }
    // With no usable zone either (bars dated in UTC): only once the date has ended in UTC-12.
    const noZone = JSON.parse(JSON.stringify(noPeriod));
    delete noZone.chart.result[0].meta.exchangeTimezoneName;
    for (const [now, last] of [
      ["2026-11-21T00:30:00Z", "2026-11-19"],
      ["2026-11-21T12:19:59Z", "2026-11-19"],
      ["2026-11-21T12:20:00Z", "2026-11-20"]
    ] as const) {
      expect([now, (await fetchAt(noZone, now)).bars.at(-1)?.date]).toEqual([now, last]);
    }
  });

  it("keeps only bars inside the requested range", async () => {
    const { yahoo } = provider([{ status: 200, body: fixture("yahoo/NVDA-2024-06.json") }]);
    const result = await yahoo.fetchDaily("NVDA", { from: "2024-06-05", to: "2024-06-07" });
    if (result.kind !== "ok") throw new Error("expected ok");
    expect(result.bars.map((bar) => bar.date)).toEqual(["2024-06-05", "2024-06-06", "2024-06-07"]);
    expect(result.skipped?.outsideRange).toBe(8);
  });

  it("maps 404 and a 'Not Found' body to not_found", async () => {
    const { yahoo } = provider([
      { status: 404, body: fixture("yahoo/not-found.json") },
      { status: 200, body: fixture("yahoo/not-found.json") }
    ]);
    expect((await yahoo.fetchDaily("PSTH", { from: "2021-01-01", to: "2026-11-21" })).kind).toBe("not_found");
    expect((await yahoo.fetchDaily("PSTH", { from: "2021-01-01", to: "2026-11-21" })).kind).toBe("not_found");
  });

  it("maps a 400 'Data doesn't exist' window to not_found", async () => {
    const body = JSON.stringify({ chart: { result: null, error: { code: "Bad Request", description: "Data doesn't exist for startDate = 1, endDate = 2" } } });
    const { yahoo } = provider([{ status: 400, body }]);
    expect((await yahoo.fetchDaily("OLD", { from: "2021-01-01", to: "2021-02-01" })).kind).toBe("not_found");
  });

  it("maps 429 to a rate-limited error", async () => {
    const { yahoo } = provider([{ status: 429, body: fixture("yahoo/429.txt") }]);
    const result = await yahoo.fetchDaily("IITU.L", { from: "2026-11-02", to: "2026-11-21" });
    expect(result).toMatchObject({ kind: "error", rateLimited: true, retryable: true });
  });

  it("maps 5xx and network failures to retryable errors", async () => {
    const { yahoo } = provider([{ status: 503, body: "unavailable" }, new TypeError("fetch failed")]);
    expect(await yahoo.fetchDaily("X", { from: "2026-11-02", to: "2026-11-21" })).toMatchObject({ kind: "error", retryable: true, rateLimited: false });
    const network = await yahoo.fetchDaily("X", { from: "2026-11-02", to: "2026-11-21" });
    expect(network).toMatchObject({ kind: "error", retryable: true });
    if (network.kind === "error") expect(network.raw?.status).toBeNull();
  });

  // Synthetic identifiers throughout: LU9999000011 is an invented ISIN whose check digit agrees.
  it("searches by ISIN and keeps the symbols that can carry prices, once each, in the provider's order", async () => {
    const body = JSON.stringify({
      quotes: [
        { symbol: "0P0000ZZZ1", quoteType: "MUTUALFUND", longname: "Synthetic Fund Z Acc" },
        { symbol: "SYNF.L", quoteType: "ETF" },
        { symbol: "SYNF.L", quoteType: "ETF" },
        { symbol: "SYNF=F", quoteType: "FUTURE" },
        { symbol: "Not a ticker at all", quoteType: "EQUITY" },
        { quoteType: "EQUITY" }
      ]
    });
    const { yahoo, calls } = provider([{ status: 200, body }]);
    const result = await yahoo.searchIsin!(" lu9999000011 ");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://query1.finance.yahoo.com/v1/finance/search?q=LU9999000011&quotesCount=6&newsCount=0");
    expect(calls[0].init?.method).toBe("GET");
    expect(calls[0].init?.body).toBeUndefined();
    const headers = calls[0].init?.headers as Record<string, string>;
    expect(Object.keys(headers).sort()).toEqual(["Accept", "Accept-Language", "User-Agent"]);
    expect(result).toMatchObject({
      kind: "ok",
      matches: [
        { symbol: "0P0000ZZZ1", fund: true },
        { symbol: "SYNF.L", fund: false }
      ]
    });
    expect(parseYahooSearch('{"quotes": []}')).toEqual([]);
    expect(parseYahooSearch('{"news": []}')).toBeNull();
    expect(parseYahooSearch("<html>")).toBeNull();
  });

  // What leaves the host: the ISIN and fixed flags in the URL, three fixed headers, no body, no
  // cookie or credential, and an instruction not to follow a redirect.
  it("pins the search request: URL, method, headers, redirect mode, and nothing else", async () => {
    const { yahoo, calls } = provider([{ status: 200, body: '{"quotes": []}' }]);
    await yahoo.searchIsin!("LU9999000011");
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://query1.finance.yahoo.com/v1/finance/search?q=LU9999000011&quotesCount=6&newsCount=0");
    const { signal, ...init } = calls[0].init ?? {};
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(init).toEqual({
      method: "GET",
      redirect: "manual",
      headers: { "User-Agent": UA, Accept: "application/json", "Accept-Language": "en-GB,en;q=0.9" }
    });
  });

  it("refuses a redirected search answer, and one larger than its byte limit", async () => {
    const { yahoo, calls } = provider([
      { status: 302, body: "" },
      { status: 200, body: JSON.stringify({ quotes: [{ symbol: "0P0000ZZZ1", quoteType: "MUTUALFUND" }], padding: "x".repeat(SEARCH_MAX_BODY_BYTES) }) }
    ]);
    expect(await yahoo.searchIsin!("LU9999000011")).toMatchObject({ kind: "error", retryable: false, rateLimited: false, message: "Redirect refused (HTTP 302)" });
    expect(await yahoo.searchIsin!("LU9999000011")).toMatchObject({ kind: "error", retryable: false, message: `Search answer exceeds ${SEARCH_MAX_BODY_BYTES} bytes`, raw: { body: null, bodyTooLarge: true } });
    expect(calls).toHaveLength(2);
  });

  it("considers only the first six entries of a search answer", async () => {
    const quotes = Array.from({ length: 40 }, (_, index) => ({ symbol: `SYN${String.fromCharCode(65 + (index % 26))}${index}`, quoteType: "EQUITY" }));
    const matches = parseYahooSearch(JSON.stringify({ quotes }));
    expect(matches?.map((match) => match.symbol)).toEqual(quotes.slice(0, 6).map((quote) => quote.symbol));
    // Unusable entries count towards the six.
    const mixed = [{ symbol: "SYNF=F", quoteType: "FUTURE" }, ...quotes];
    expect(parseYahooSearch(JSON.stringify({ quotes: mixed }))).toHaveLength(5);
  });

  it("drops chart metadata that is not of its shape before anything can store it", () => {
    const body = JSON.parse(fixture("yahoo/NVDA-2024-06.json"));
    const meta = body.chart.result[0].meta;
    meta.symbol = "Synthetic account note 12345678";
    meta.currency = "US Dollars";
    meta.exchangeName = "An exchange name that is far longer than any exchange code";
    meta.instrumentType = "Equity; see note";
    const result = parseYahooChart(JSON.stringify(body), "NVDA", { from: "2024-05-31", to: "2024-06-14" }, new Date("2026-11-21T12:00:00Z"), rawExchange(null));
    expect(result).toMatchObject({ kind: "ok", symbol: "NVDA", meta: { currencyRaw: null, exchangeName: null, instrumentType: null } });
    const plain = parseYahooChart(fixture("yahoo/NVDA-2024-06.json"), "NVDA", { from: "2024-05-31", to: "2024-06-14" }, new Date("2026-11-21T12:00:00Z"), rawExchange(null));
    expect(plain).toMatchObject({ kind: "ok", symbol: "NVDA", meta: { currencyRaw: "USD", instrumentType: "EQUITY" } });
  });

  it("sends nothing that is not a well-formed ISIN, check digit included", async () => {
    const { yahoo, calls } = provider([]);
    expect(await yahoo.searchIsin!("Synthetic Growth Fund")).toEqual({ kind: "ok", matches: [], raw: null });
    expect(await yahoo.searchIsin!("SYNFZACC")).toEqual({ kind: "ok", matches: [], raw: null });
    // The right shape with a check digit that disagrees.
    expect(await yahoo.searchIsin!("LU9999000012")).toEqual({ kind: "ok", matches: [], raw: null });
    expect(calls).toHaveLength(0);
  });

  it("reports a failed ISIN search so the instrument is retried soon", async () => {
    const { yahoo } = provider([
      { status: 429, body: fixture("yahoo/429.txt") },
      { status: 200, body: "<html>" },
      { status: 503, body: "unavailable" },
      { status: 404, body: "{}" }
    ]);
    expect(await yahoo.searchIsin!("LU9999000011")).toMatchObject({ kind: "error", rateLimited: true, retryable: true });
    expect(await yahoo.searchIsin!("LU9999000011")).toMatchObject({ kind: "error", retryable: false, message: "Unexpected search body" });
    expect(await yahoo.searchIsin!("LU9999000011")).toMatchObject({ kind: "error", retryable: true, rateLimited: false, message: "HTTP 503" });
    expect(await yahoo.searchIsin!("LU9999000011")).toMatchObject({ kind: "error", retryable: false, message: "HTTP 404" });
  });

  it("maps malformed JSON to a non-retryable error", async () => {
    const { yahoo } = provider([{ status: 200, body: '{"chart": {"result": [' }]);
    expect(await yahoo.fetchDaily("X", { from: "2026-11-02", to: "2026-11-21" })).toMatchObject({ kind: "error", retryable: false, rateLimited: false });
  });
});
