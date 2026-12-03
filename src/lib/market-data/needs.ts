/**
 * Shared market-data needs: how far back each instrument's listing and each currency's ECB
 * rates are needed. They are the only thing the market-data refresh knows about users'
 * portfolios, and they are plaintext shared reference data: an instrument or currency and a
 * year, with no user id (docs/PRIVACY_MODEL.md "Known residual leaks": history depth).
 *
 * An import commit records the needs of the rows it inserted (`recordMarketDataNeeds`, in the
 * commit's transaction): each instrument's in `InstrumentMarketNeed` whether or not it has a
 * market link yet, and on its link when there is one; symbol resolution sets a new link's need
 * from the resolving user's trades. Readers take the earlier of an instrument's two records
 * (`instrumentNeeds`), so an import whose instrument had no link keeps its year even when another
 * user's resolution creates the link from a later one. Needs are only ever lowered.
 */
import { Prisma, type PrismaClient } from "@prisma/client";
import { majorCurrency } from "@/lib/market-data/currency";

type Db = PrismaClient | Prisma.TransactionClient;

/** 1 January (UTC) of the year an instant falls in: the granularity of every need. */
export function neededFromDate(instant: Date): Date {
  return new Date(Date.UTC(instant.getUTCFullYear(), 0, 1));
}

export type MarketDataNeeds = {
  /** Instrument id → earliest need. */
  instruments: Map<string, Date>;
  /** Major currency code (never EUR) → earliest need. */
  currencies: Map<string, Date>;
};

export function emptyNeeds(): MarketDataNeeds {
  return { instruments: new Map(), currencies: new Map() };
}

function lower(map: Map<string, Date>, key: string, date: Date) {
  const current = map.get(key);
  if (!current || date < current) map.set(key, date);
}

/** Adds one ledger row's needs: its instrument, and every currency its cash can move in. */
export function addNeeds(needs: MarketDataNeeds, row: { instrumentId: string | null; tradeDate: Date; currencies: Array<string | null | undefined> }): void {
  const from = neededFromDate(row.tradeDate);
  if (row.instrumentId) lower(needs.instruments, row.instrumentId, from);
  for (const raw of row.currencies) {
    if (!raw || !raw.trim()) continue;
    const code = majorCurrency(raw.trim());
    if (!/^[A-Z]{3}$/.test(code) || code === "EUR") continue;
    lower(needs.currencies, code, from);
  }
}

/**
 * Lowers the stored needs to cover `needs`: each instrument's market link's when it has one, its
 * recorded need (inserted when it has none), and each currency's. One statement each, compared on
 * the row as it is when the statement takes its lock, so nothing recorded meanwhile is raised.
 * Links are written before recorded needs, the order a resolution takes them in.
 */
export async function recordMarketDataNeeds(db: Db, needs: MarketDataNeeds): Promise<void> {
  if (needs.instruments.size > 0) {
    const ids = [...needs.instruments.keys()].sort();
    const dates = ids.map((id) => needs.instruments.get(id)!.toISOString().slice(0, 10));
    await db.$executeRaw(Prisma.sql`
      UPDATE "InstrumentMarketLink" AS l
      SET "neededFrom" = v.needed
      FROM unnest(${ids}::text[], ${dates}::date[]) AS v(id, needed)
      WHERE l."instrumentId" = v.id AND (l."neededFrom" IS NULL OR l."neededFrom" > v.needed)`);
    await db.$executeRaw(Prisma.sql`
      INSERT INTO "InstrumentMarketNeed" ("instrumentId", "neededFrom")
      SELECT id, needed FROM unnest(${ids}::text[], ${dates}::date[]) AS v(id, needed)
      ON CONFLICT ("instrumentId") DO UPDATE SET "neededFrom" = EXCLUDED."neededFrom"
      WHERE "InstrumentMarketNeed"."neededFrom" > EXCLUDED."neededFrom"`);
  }
  if (needs.currencies.size > 0) {
    const codes = [...needs.currencies.keys()].sort();
    const dates = codes.map((code) => needs.currencies.get(code)!.toISOString().slice(0, 10));
    await db.$executeRaw(Prisma.sql`
      INSERT INTO "FxCurrencyNeed" ("currency", "neededFrom")
      SELECT code, needed FROM unnest(${codes}::text[], ${dates}::date[]) AS v(code, needed)
      ON CONFLICT ("currency") DO UPDATE SET "neededFrom" = EXCLUDED."neededFrom"
      WHERE "FxCurrencyNeed"."neededFrom" > EXCLUDED."neededFrom"`);
  }
}

/**
 * Lowers one instrument's need to `neededFrom` where it is later or unset: its link's (when it has
 * one), then its recorded need (inserted when it has none). Each in one statement, compared on the
 * row as it is when the statement takes its lock, so a need an import recorded meanwhile is never
 * raised again.
 */
export async function lowerInstrumentNeed(db: Db, instrumentId: string, neededFrom: Date): Promise<void> {
  await db.instrumentMarketLink.updateMany({
    where: { instrumentId, OR: [{ neededFrom: null }, { neededFrom: { gt: neededFrom } }] },
    data: { neededFrom }
  });
  const day = neededFrom.toISOString().slice(0, 10);
  await db.$executeRaw(Prisma.sql`
    INSERT INTO "InstrumentMarketNeed" ("instrumentId", "neededFrom") VALUES (${instrumentId}, ${day}::date)
    ON CONFLICT ("instrumentId") DO UPDATE SET "neededFrom" = EXCLUDED."neededFrom"
    WHERE "InstrumentMarketNeed"."neededFrom" > EXCLUDED."neededFrom"`);
}

/** The earliest of two optional needs. */
export function earlierNeed(a: Date | null | undefined, b: Date | null | undefined): Date | null {
  if (!a) return b ?? null;
  if (!b) return a;
  return a < b ? a : b;
}

/**
 * Each instrument's recorded need: the earlier of its `InstrumentMarketNeed` row and its link's
 * `neededFrom`. Instruments with neither are absent.
 */
export async function instrumentNeeds(db: Db, instrumentIds: string[]): Promise<Map<string, Date>> {
  if (instrumentIds.length === 0) return new Map();
  const [recorded, links] = await Promise.all([
    db.instrumentMarketNeed.findMany({ where: { instrumentId: { in: instrumentIds } }, select: { instrumentId: true, neededFrom: true } }),
    db.instrumentMarketLink.findMany({ where: { instrumentId: { in: instrumentIds }, neededFrom: { not: null } }, select: { instrumentId: true, neededFrom: true } })
  ]);
  const out = new Map<string, Date>();
  for (const row of [...recorded, ...links]) {
    const need = earlierNeed(out.get(row.instrumentId), row.neededFrom);
    if (need) out.set(row.instrumentId, need);
  }
  return out;
}

/** The earliest need of any instrument link, recorded instrument need, or currency: where benchmarks and FX start. */
export async function earliestNeededFrom(db: Db): Promise<Date | null> {
  const [links, instruments, currencies] = await Promise.all([
    db.instrumentMarketLink.aggregate({ _min: { neededFrom: true } }),
    db.instrumentMarketNeed.aggregate({ _min: { neededFrom: true } }),
    db.fxCurrencyNeed.aggregate({ _min: { neededFrom: true } })
  ]);
  const dates = [links._min.neededFrom, instruments._min.neededFrom, currencies._min.neededFrom].filter((date): date is Date => date !== null);
  return dates.length ? new Date(Math.min(...dates.map((date) => date.getTime()))) : null;
}
