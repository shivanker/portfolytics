import { TransactionType } from "@prisma/client";
import { describe, expect, it } from "vitest";
import type { CanonicalAccount } from "@/lib/ledger/types";
import {
  SnapTradeEvidenceError,
  deriveSnapTradeAccountIdentity,
  mapSnapTradeActivity,
  mapSnapTradeBalances,
  mapSnapTradePositions,
  parseSnapTradeJson,
  slugifyInstitutionName,
  snapTradeAccountSchema,
  snapTradeActivitySchema,
  snapTradeBalancesResponseSchema,
  snapTradePositionsResponseSchema,
  toReportingDate
} from "@/lib/snaptrade/mapping";

const account: CanonicalAccount = {
  institutionSlug: "trading-212",
  name: "Trading 212 ISA",
  durableKey: "inst:54953432",
  externalId: "st-acct-1"
};

function parseActivity(activity: Record<string, unknown>) {
  return snapTradeActivitySchema.parse(
    parseSnapTradeJson(JSON.stringify(activity))
  );
}

describe("parseSnapTradeJson", () => {
  it("decodes every JSON number as its exact decimal string", () => {
    const parsed = parseSnapTradeJson(
      '{"cash":300.71000000000000001,"count":5,"nested":[{"price":0.1}]}'
    ) as { cash: unknown; count: unknown; nested: Array<{ price: unknown }> };
    expect(parsed.cash).toBe("300.71000000000000001");
    expect(parsed.count).toBe("5");
    expect(parsed.nested[0].price).toBe("0.1");
  });
});

describe("slugifyInstitutionName", () => {
  it("produces stable kebab-case slugs", () => {
    expect(slugifyInstitutionName("Trading 212")).toBe("trading-212");
    expect(slugifyInstitutionName("Interactive Brokers (U.K.) Ltd")).toBe(
      "interactive-brokers-u-k-ltd"
    );
    expect(slugifyInstitutionName("???")).toBe("unknown-institution");
  });
});

describe("deriveSnapTradeAccountIdentity", () => {
  const baseAccount = {
    id: "b2a-uuid",
    name: "Robinhood Individual",
    number: "Q6542138443",
    institution_account_id: "54953432",
    institution_name: "Trading 212",
    account_category: "INVESTMENT",
    raw_type: "Stocks ISA",
    sync_status: {
      transactions: { initial_sync_completed: true, last_successful_sync: "2026-08-28" },
      holdings: { initial_sync_completed: true, last_successful_sync: "2026-08-29T04:00:00Z" }
    }
  };

  it("orders durable-key candidates institution id, number, snaptrade id", () => {
    const identity = deriveSnapTradeAccountIdentity(snapTradeAccountSchema.parse(baseAccount));
    expect(identity.candidates).toEqual(["inst:54953432", "num:Q6542138443", "stid:b2a-uuid"]);
    expect(identity.institutionSlug).toBe("trading-212");
    expect(identity.canonical.externalId).toBe("b2a-uuid");
    expect(identity.canonical.brokerAccountRef).toBe("Q6542138443");
    expect(identity.canonical.accountType).toBe("ISA");
    expect(identity.holdingsEvidenceUsable).toBe(true);
    expect(identity.transactionsSyncedThrough).toBe("2026-08-28");
  });

  it("falls back to the SnapTrade id when durable metadata is missing", () => {
    const identity = deriveSnapTradeAccountIdentity(
      snapTradeAccountSchema.parse({
        ...baseAccount,
        number: "  ",
        institution_account_id: null
      })
    );
    expect(identity.candidates).toEqual(["stid:b2a-uuid"]);
  });

  it("marks holdings evidence unusable when the broker hides holdings or the initial sync is incomplete", () => {
    const hidden = deriveSnapTradeAccountIdentity(
      snapTradeAccountSchema.parse({
        ...baseAccount,
        sync_status: {
          ...baseAccount.sync_status,
          holdings: { initial_sync_completed: true, holdings_unavailable: true }
        }
      })
    );
    expect(hidden.holdingsEvidenceUsable).toBe(false);

    const syncing = deriveSnapTradeAccountIdentity(
      snapTradeAccountSchema.parse({
        ...baseAccount,
        sync_status: { holdings: { initial_sync_completed: false } }
      })
    );
    expect(syncing.holdingsEvidenceUsable).toBe(false);
  });
});

describe("mapSnapTradeActivity", () => {
  it("maps a BUY with exact decimals, provider-signed amount, and snaptrade aliases", () => {
    const activity = parseActivity({
      id: "act-1",
      type: "BUY",
      trade_date: "2026-08-20T14:30:00Z",
      settlement_date: "2026-08-22T00:00:00Z",
      currency: { code: "GBP" },
      units: 1.0000001,
      price: 90.125,
      amount: -90.13,
      fee: 0.5,
      description: "Buy VWRP",
      external_reference_id: "order-9",
      institution: "Trading 212",
      symbol: {
        id: "sym-uuid",
        symbol: "VWRP.L",
        raw_symbol: "VWRP",
        description: "Vanguard FTSE All-World",
        currency: { code: "GBP" },
        exchange: { code: "LSE" },
        figi_code: "BBG00KKR03D0"
      }
    });

    const mapped = mapSnapTradeActivity(activity, account);
    expect(mapped.type).toBe(TransactionType.BUY);
    expect(mapped.quantity).toBe("1.0000001");
    expect(mapped.price).toBe("90.125");
    expect(mapped.amount).toBe("-90.13");
    expect(mapped.fees).toBe("0.5");
    expect(mapped.currency).toBe("GBP");
    expect(mapped.externalId).toBe("act-1");
    expect(mapped.tradeDate.toISOString()).toBe("2026-08-20T14:30:00.000Z");
    expect(mapped.settleDate?.toISOString()).toBe("2026-08-22T00:00:00.000Z");
    expect(mapped.instrument?.symbol).toBe("VWRP.L");
    expect(mapped.instrument?.figi).toBe("BBG00KKR03D0");
    expect(mapped.instrument?.aliases).toEqual([
      { source: "snaptrade", aliasType: "universal_symbol_id", aliasValue: "sym-uuid" },
      { source: "snaptrade", aliasType: "symbol", aliasValue: "VWRP.L" }
    ]);
    expect(mapped.metadata).toMatchObject({
      snapTrade: { activityId: "act-1", type: "BUY", externalReferenceId: "order-9" }
    });
  });

  it("maps cash flows, transfers by sign, and unknown types honestly", () => {
    const base = {
      id: "act",
      currency: { code: "GBP" },
      settlement_date: "2026-08-01T00:00:00Z"
    };
    expect(mapSnapTradeActivity(parseActivity({ ...base, type: "CONTRIBUTION", amount: 100 }), account).type).toBe(
      TransactionType.DEPOSIT
    );
    expect(mapSnapTradeActivity(parseActivity({ ...base, type: "WITHDRAWAL", amount: -50 }), account).type).toBe(
      TransactionType.WITHDRAWAL
    );
    expect(mapSnapTradeActivity(parseActivity({ ...base, type: "REI", amount: -10 }), account).type).toBe(
      TransactionType.BUY
    );
    expect(
      mapSnapTradeActivity(parseActivity({ ...base, type: "TRANSFER", amount: 25 }), account).type
    ).toBe(TransactionType.TRANSFER_IN);
    expect(
      mapSnapTradeActivity(parseActivity({ ...base, type: "TRANSFER", amount: -25 }), account).type
    ).toBe(TransactionType.TRANSFER_OUT);
    expect(
      mapSnapTradeActivity(
        parseActivity({ ...base, type: "TRANSFER", amount: null, units: -2 }),
        account
      ).type
    ).toBe(TransactionType.TRANSFER_OUT);
    expect(
      mapSnapTradeActivity(parseActivity({ ...base, type: "TRANSFER", amount: null }), account).type
    ).toBe(TransactionType.UNKNOWN);
    expect(
      mapSnapTradeActivity(parseActivity({ ...base, type: "OPTIONEXERCISE" }), account).type
    ).toBe(TransactionType.UNKNOWN);
  });

  it("derives in-kind transfer direction from units when the cash leg is zero", () => {
    const base = {
      id: "act",
      currency: { code: "GBP" },
      settlement_date: "2026-08-01T00:00:00Z",
      type: "TRANSFER",
      amount: 0
    };
    expect(mapSnapTradeActivity(parseActivity({ ...base, units: -10 }), account).type).toBe(
      TransactionType.TRANSFER_OUT
    );
    expect(mapSnapTradeActivity(parseActivity({ ...base, units: 10 }), account).type).toBe(
      TransactionType.TRANSFER_IN
    );
    expect(mapSnapTradeActivity(parseActivity({ ...base, units: 0 }), account).type).toBe(
      TransactionType.UNKNOWN
    );
  });

  it("only books a missing amount as zero for asset-only events", () => {
    const base = {
      id: "act",
      currency: { code: "GBP" },
      settlement_date: "2026-08-01T00:00:00Z",
      amount: null,
      units: 10,
      price: 90.5
    };
    expect(mapSnapTradeActivity(parseActivity({ ...base, type: "BUY" }), account).amount).toBeNull();
    expect(mapSnapTradeActivity(parseActivity({ ...base, type: "DIVIDEND" }), account).amount).toBeNull();
    expect(mapSnapTradeActivity(parseActivity({ ...base, type: "SPLIT" }), account).amount).toBe("0");
    expect(
      mapSnapTradeActivity(parseActivity({ ...base, type: "EXTERNAL_ASSET_TRANSFER_IN" }), account)
        .amount
    ).toBe("0");
  });

  it("falls back to the settlement date and reports asset-only events with amount 0", () => {
    const mapped = mapSnapTradeActivity(
      parseActivity({
        id: "act-2",
        type: "STOCK_DIVIDEND",
        trade_date: null,
        settlement_date: "2026-07-01T00:00:00Z",
        currency: { code: "USD" },
        units: 3,
        amount: null
      }),
      account
    );
    expect(mapped.type).toBe(TransactionType.DIVIDEND);
    expect(mapped.tradeDate.toISOString()).toBe("2026-07-01T00:00:00.000Z");
    expect(mapped.amount).toBe("0");
  });

  it("leaves security-denominated activities without a fiat currency so they stage INVALID", () => {
    const mapped = mapSnapTradeActivity(
      parseActivity({
        id: "act-3",
        type: "BUY",
        settlement_date: "2026-07-01T00:00:00Z",
        currency: null,
        currency_universal_symbol: { id: "btc", symbol: "BTC" },
        amount: -0.01
      }),
      account
    );
    expect(mapped.currency).toBe("");
  });
});

describe("mapSnapTradePositions", () => {
  const response = (results: unknown[], asOf = "2026-08-29T14:30:00Z") =>
    snapTradePositionsResponseSchema.parse(
      parseSnapTradeJson(JSON.stringify({ results, data_freshness: { as_of: asOf } }))
    );

  it("keeps decimal strings exact and computes market value in the position currency", () => {
    const mapped = mapSnapTradePositions(
      response([
        {
          instrument: {
            kind: "etf",
            id: "inst-uuid",
            symbol: "VWRP.L",
            raw_symbol: "VWRP",
            description: "Vanguard FTSE All-World",
            currency: "GBP",
            exchange: "LSE",
            figi_instrument: { figi_code: "BBG00KKR03D0" }
          },
          units: "8.0000000001",
          price: "90.5",
          currency: "GBP"
        }
      ])
    );
    expect(mapped.asOf.toISOString()).toBe("2026-08-29T14:30:00.000Z");
    expect(mapped.rows).toHaveLength(1);
    expect(mapped.rows[0].quantity).toBe("8.0000000001");
    expect(mapped.rows[0].marketValue).toBe("724.00000000905");
    expect(mapped.rows[0].currency).toBe("GBP");
    expect(mapped.rows[0].identity.figi).toBe("BBG00KKR03D0");
    expect(mapped.rows[0].identity.aliases).toEqual([
      { source: "snaptrade", aliasType: "instrument_id", aliasValue: "inst-uuid" },
      { source: "snaptrade", aliasType: "symbol", aliasValue: "VWRP.L" }
    ]);
  });

  it("omits market value when the price or currency is unknown", () => {
    const mapped = mapSnapTradePositions(
      response([{ instrument: { id: "x", symbol: "ABC" }, units: "1", price: null }])
    );
    expect(mapped.rows[0].marketValue).toBeUndefined();
    expect(mapped.rows[0].currency).toBeUndefined();
  });

  it("refuses to assert complete evidence when a position has no units", () => {
    expect(() =>
      mapSnapTradePositions(response([{ instrument: { id: "x", symbol: "ABC" }, units: null }]))
    ).toThrow(SnapTradeEvidenceError);
  });

  it("refuses positions with no usable instrument identity", () => {
    expect(() => mapSnapTradePositions(response([{ instrument: {}, units: "1" }]))).toThrow(
      SnapTradeEvidenceError
    );
  });

  it("refuses an invalid data freshness timestamp", () => {
    expect(() => mapSnapTradePositions(response([], "not-a-date"))).toThrow(SnapTradeEvidenceError);
  });
});

describe("mapSnapTradeBalances", () => {
  const response = (rows: unknown[]) =>
    snapTradeBalancesResponseSchema.parse(parseSnapTradeJson(JSON.stringify(rows)));

  it("normalizes currency codes and sums duplicate currencies exactly", () => {
    expect(
      mapSnapTradeBalances(
        response([
          { currency: { code: "gbp" }, cash: 290.1 },
          { currency: { code: "GBP" }, cash: 0.23 },
          { currency: { code: "USD" }, cash: -12.5, buying_power: 100 }
        ])
      )
    ).toEqual([
      { currency: "GBP", balance: "290.33" },
      { currency: "USD", balance: "-12.5" }
    ]);
  });

  it("refuses to assert cash evidence when any balance is unknown", () => {
    expect(() =>
      mapSnapTradeBalances(response([{ currency: { code: "GBP" }, cash: null }]))
    ).toThrow(SnapTradeEvidenceError);
    expect(() => mapSnapTradeBalances(response([{ cash: 5 }]))).toThrow(SnapTradeEvidenceError);
  });
});

describe("toReportingDate", () => {
  it("formats UTC dates as YYYY-MM-DD", () => {
    expect(toReportingDate(new Date("2026-08-30T23:59:59Z"))).toBe("2026-08-30");
  });
});
