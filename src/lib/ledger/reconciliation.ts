import type { PrismaClient } from "@prisma/client";
import { ReconciliationItemKind, ReconciliationStatus } from "@prisma/client";
import { D, Decimal, isEffectivelyZero } from "@/lib/decimal";
import { withAccounts } from "@/lib/ledger/accounts";
import { computeLedgerHoldings, loadLedgerInputs, type LedgerCash, type LedgerHolding } from "@/lib/ledger/holdings";
import { readLedgerSnapshot } from "@/lib/ledger/loader";
import type { LedgerTransactionInput } from "@/lib/ledger/stepper";
import type { VaultContext } from "@/lib/vault/context";
import { latestCompleteSets, type VaultSnapshotSet } from "@/lib/vault/repos/broker-evidence";
import { createReconciliationRun, latestReconciliationRun, type VaultReconciliationRun } from "@/lib/vault/repos/reconciliation-runs";

const tolerance = {
  quantity: "0.000001",
  cash: "0.01"
};

type ReconciliationDraft = {
  accountId: string;
  brokerSnapshotSetId?: string;
  instrumentId?: string;
  kind: ReconciliationItemKind;
  currency?: string;
  ledgerQuantity?: Decimal;
  brokerQuantity?: Decimal;
  ledgerAmount?: Decimal;
  brokerAmount?: Decimal;
  deltaQuantity?: Decimal;
  deltaAmount?: Decimal;
  status: ReconciliationStatus;
  ledgerThrough?: string | null;
};

const DAY_MS = 86_400_000;

/**
 * The instant a piece of evidence's ledger ends: the end of its UTC day, so every row dated that
 * day counts and none dated later does. The day, not the instant: a row from a source that gives
 * only a date carries a nominal time of day, and the broker's report already shows it (as
 * `compareBrokerSnapshotFile` takes a snapshot file). Null when the evidence has no usable date:
 * not a real instant, or a day after today's (UTC), which the broker cannot have seen; such
 * evidence is compared with the present ledger, and its items say so.
 */
export function evidenceCutoff(asOf: Date, now: Date): number | null {
  const time = asOf.getTime();
  if (!Number.isFinite(time)) return null;
  const dayEnd = Math.floor(time / DAY_MS) * DAY_MS + DAY_MS;
  return dayEnd > Math.floor(now.getTime() / DAY_MS) * DAY_MS + DAY_MS ? null : dayEnd;
}

type AccountLedger = { holdings: LedgerHolding[]; cash: LedgerCash[]; through: string | null };

/**
 * Each account's holdings and cash as of a piece of evidence (`ledgerAt`), and as of now
 * (`present`). Accounts step independently, so an account's rows alone give its figures on any
 * day; each account and cutoff is replayed once and kept for this run only.
 */
function ledgerViews(rows: ReadonlyArray<{ input: LedgerTransactionInput; tradeDate: Date }>, now: Date) {
  const present = computeLedgerHoldings(rows.map((row) => row.input));
  const byAccount = new Map<string, Array<{ input: LedgerTransactionInput; tradeDate: Date }>>();
  for (const row of rows) {
    const list = byAccount.get(row.input.accountId);
    if (list) list.push(row);
    else byAccount.set(row.input.accountId, [row]);
  }
  const replayed = new Map<string, AccountLedger>();
  return {
    present,
    ledgerAt(accountId: string, asOf: Date): AccountLedger {
      const cutoff = evidenceCutoff(asOf, now);
      if (cutoff === null) {
        return { holdings: present.holdings.filter((h) => h.accountId === accountId), cash: present.cash.filter((c) => c.accountId === accountId), through: null };
      }
      const key = `${accountId}|${cutoff}`;
      let view = replayed.get(key);
      if (!view) {
        const own = (byAccount.get(accountId) ?? []).filter((row) => row.tradeDate.getTime() < cutoff);
        const at = computeLedgerHoldings(own.map((row) => row.input));
        view = { holdings: at.holdings, cash: at.cash, through: new Date(cutoff - DAY_MS).toISOString().slice(0, 10) };
        replayed.set(key, view);
      }
      return view;
    }
  };
}

/**
 * Compares each account's newest complete broker evidence with the ledger as of that evidence:
 * the account's rows dated up to the end of the evidence's UTC day, per domain (positions and
 * cash can come from sets of different dates). A row dated after the evidence is not a
 * difference, and a difference on the evidence's day is not hidden by a later row. Evidence
 * without a usable date (`evidenceCutoff`) is compared with the present ledger, and each of its
 * items records which ledger it was compared with (`ledgerThrough`). Accounts without evidence
 * show their present figures as STALE.
 *
 * The ledger and both evidence domains are read from one state of the database
 * (`readLedgerSnapshot`): a statement that commits its rows and its evidence together is either
 * wholly in the comparison or wholly out of it, never its evidence against a ledger without its
 * rows. `hooks.afterLedger` (a test seam) runs inside that read, after the ledger is read and
 * before the evidence is.
 */
export async function runReconciliation(prisma: PrismaClient, vault: VaultContext, opts: { now?: Date; hooks?: { afterLedger?: () => Promise<void> | void } } = {}) {
  const now = opts.now ?? new Date();
  const { transactions, inputs, positionSets, cashSets } = await readLedgerSnapshot(prisma, async (db) => {
    const ledgerRead = await loadLedgerInputs(db, vault);
    await opts.hooks?.afterLedger?.();
    // Newest complete set per account, positions and cash chosen independently, on the
    // authenticated as-of time (then creation time, then id).
    const positionSets = await latestCompleteSets(db, vault, "positions");
    const cashSets = await latestCompleteSets(db, vault, "cash");
    return { ...ledgerRead, positionSets, cashSets };
  });
  const views = ledgerViews(
    inputs.map((input, index) => ({ input, tradeDate: transactions[index].tradeDate })),
    now
  );
  const ledger = views.present;
  // Accounts in id order.
  const byAccount = (sets: Map<string, VaultSnapshotSet>) => [...sets.values()].sort((a, b) => (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0));
  const latestPositionSets = byAccount(positionSets);
  const latestCashSets = byAccount(cashSets);

  const items: ReconciliationDraft[] = [];
  const positionSetsByAccount = new Map(
    latestPositionSets.map((set) => [set.accountId, set])
  );
  const cashSetsByAccount = new Map(latestCashSets.map((set) => [set.accountId, set]));

  for (const set of latestPositionSets) {
    const asOfSet = views.ledgerAt(set.accountId, set.asOf);
    const ledgerByInstrument = new Map(asOfSet.holdings.map((holding) => [holding.instrumentId, holding]));

    // A broker can report one security as several positions (two trading lines of one ISIN, in
    // different currencies); the ledger holds it as one instrument, so their quantities add up.
    const brokerByInstrument = new Map<string, Decimal>();
    for (const position of set.positions) {
      brokerByInstrument.set(position.instrumentId, (brokerByInstrument.get(position.instrumentId) ?? new Decimal(0)).plus(D(position.quantity)));
    }

    for (const [instrumentId, brokerQuantity] of brokerByInstrument) {
      const broker = { instrumentId };
      const ledgerHolding = ledgerByInstrument.get(broker.instrumentId);
      ledgerByInstrument.delete(broker.instrumentId);
      const ledgerQuantity = ledgerHolding?.quantity ?? new Decimal(0);
      const deltaQuantity = ledgerQuantity.minus(brokerQuantity);
      items.push({
        accountId: set.accountId,
        brokerSnapshotSetId: set.id,
        ledgerThrough: asOfSet.through,
        instrumentId: broker.instrumentId,
        kind: ReconciliationItemKind.POSITION,
        ledgerQuantity,
        brokerQuantity,
        deltaQuantity,
        status: isEffectivelyZero(deltaQuantity, tolerance.quantity)
          ? ReconciliationStatus.MATCHED
          : ReconciliationStatus.MISMATCHED
      });
    }

    for (const missingBroker of ledgerByInstrument.values()) {
      items.push({
        accountId: set.accountId,
        brokerSnapshotSetId: set.id,
        ledgerThrough: asOfSet.through,
        instrumentId: missingBroker.instrumentId,
        kind: ReconciliationItemKind.POSITION,
        ledgerQuantity: missingBroker.quantity,
        brokerQuantity: new Decimal(0),
        deltaQuantity: missingBroker.quantity,
        status: isEffectivelyZero(missingBroker.quantity, tolerance.quantity)
          ? ReconciliationStatus.MATCHED
          : ReconciliationStatus.MISMATCHED
      });
    }
  }

  for (const holding of ledger.holdings) {
    if (positionSetsByAccount.has(holding.accountId)) continue;
    items.push({
      accountId: holding.accountId,
      instrumentId: holding.instrumentId,
      kind: ReconciliationItemKind.POSITION,
      ledgerQuantity: holding.quantity,
      status: ReconciliationStatus.STALE
    });
  }

  for (const set of latestCashSets) {
    const asOfSet = views.ledgerAt(set.accountId, set.asOf);
    const ledgerByCurrency = new Map(asOfSet.cash.map((cash) => [cash.currency, cash]));

    for (const broker of set.cashBalances) {
      const ledgerCash = ledgerByCurrency.get(broker.currency);
      ledgerByCurrency.delete(broker.currency);
      const ledgerAmount = ledgerCash?.balance ?? new Decimal(0);
      const brokerAmount = D(broker.balance);
      const deltaAmount = ledgerAmount.minus(brokerAmount);
      items.push({
        accountId: set.accountId,
        brokerSnapshotSetId: set.id,
        ledgerThrough: asOfSet.through,
        kind: ReconciliationItemKind.CASH,
        currency: broker.currency,
        ledgerAmount,
        brokerAmount,
        deltaAmount,
        status: isEffectivelyZero(deltaAmount, tolerance.cash)
          ? ReconciliationStatus.MATCHED
          : ReconciliationStatus.MISMATCHED
      });
    }

    for (const missingBroker of ledgerByCurrency.values()) {
      items.push({
        accountId: set.accountId,
        brokerSnapshotSetId: set.id,
        ledgerThrough: asOfSet.through,
        kind: ReconciliationItemKind.CASH,
        currency: missingBroker.currency,
        ledgerAmount: missingBroker.balance,
        brokerAmount: new Decimal(0),
        deltaAmount: missingBroker.balance,
        status: isEffectivelyZero(missingBroker.balance, tolerance.cash)
          ? ReconciliationStatus.MATCHED
          : ReconciliationStatus.MISMATCHED
      });
    }
  }

  for (const cash of ledger.cash) {
    if (cashSetsByAccount.has(cash.accountId)) continue;
    items.push({
      accountId: cash.accountId,
      kind: ReconciliationItemKind.CASH,
      currency: cash.currency,
      ledgerAmount: cash.balance,
      status: ReconciliationStatus.STALE
    });
  }

  const status = items.some((item) => item.status === ReconciliationStatus.MISMATCHED)
    ? ReconciliationStatus.MISMATCHED
    : items.some((item) => item.status === ReconciliationStatus.STALE)
      ? ReconciliationStatus.STALE
      : ReconciliationStatus.MATCHED;

  const run = await createReconciliationRun(prisma, vault, { status, tolerance, items });
  return presentReconciliationRun(prisma, vault, run);
}

/**
 * A stored run as the route and page show it: each item with its instrument from the shared
 * catalogue (null when the catalogue no longer has it) and its decrypted account (null for an
 * account that no longer exists).
 */
export async function presentReconciliationRun(prisma: PrismaClient, vault: VaultContext, run: VaultReconciliationRun) {
  const instrumentIds = [...new Set(run.items.map((item) => item.instrumentId).filter((id): id is string => id !== null))];
  const instruments = new Map(
    (instrumentIds.length ? await prisma.instrument.findMany({ where: { id: { in: instrumentIds } } }) : []).map((instrument) => [instrument.id, instrument])
  );
  const items = run.items.map((item) => ({ ...item, instrument: item.instrumentId ? instruments.get(item.instrumentId) ?? null : null }));
  const { userId: _userId, ...rest } = run;
  void _userId;
  return { ...rest, items: await withAccounts(prisma, vault, items) };
}

/** The user's newest stored run, presented, or null. */
export async function latestPresentedRun(prisma: PrismaClient, vault: VaultContext) {
  const run = await latestReconciliationRun(prisma, vault);
  return run ? presentReconciliationRun(prisma, vault, run) : null;
}
