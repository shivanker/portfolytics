import type { PrismaClient } from "@prisma/client";
import { ReconciliationItemKind, ReconciliationStatus } from "@prisma/client";
import { D, Decimal, isEffectivelyZero } from "@/lib/decimal";
import { withAccounts } from "@/lib/ledger/accounts";
import { evidenceCutoff } from "@/lib/ledger/evidence-cutoff";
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

type AccountLedger = { holdings: LedgerHolding[]; cash: LedgerCash[]; through: string | null };

/**
 * Each account's holdings and cash as of a piece of evidence (`ledgerAt`), and as of now
 * (`present`). Accounts step independently, so an account's rows alone give its figures on any
 * day; each account and cutoff is replayed once and kept for this run only. Which rows count is
 * `evidenceCutoff`'s (`evidence-cutoff.ts`): up to the instant of a statement's own evidence, or
 * the end of the stated day of a manual set; evidence without a usable date gets the present
 * ledger.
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
    ledgerAt(set: VaultSnapshotSet): AccountLedger {
      const accountId = set.accountId;
      const cutoff = evidenceCutoff(set, now);
      if (cutoff === null) {
        return { holdings: present.holdings.filter((h) => h.accountId === accountId), cash: present.cash.filter((c) => c.accountId === accountId), through: null };
      }
      const key = `${accountId}|${cutoff.end}|${cutoff.through}`;
      let view = replayed.get(key);
      if (!view) {
        const own = (byAccount.get(accountId) ?? []).filter((row) => row.tradeDate.getTime() <= cutoff.end);
        const at = computeLedgerHoldings(own.map((row) => row.input));
        view = { holdings: at.holdings, cash: at.cash, through: cutoff.through };
        replayed.set(key, view);
      }
      return view;
    }
  };
}

/**
 * Compares each account's newest complete broker evidence with the ledger as of that evidence,
 * per domain (positions and cash can come from sets of different dates): a statement's own
 * evidence with the account's rows up to its as-of instant, a manual set with the rows up to the
 * end of its stated day (`evidenceCutoff`). A row after the evidence is not a difference, and a
 * difference before it is not hidden by a later row. Evidence without a usable date is compared
 * with the present ledger, and each item records which ledger it was compared with
 * (`ledgerThrough`). Accounts without evidence show their present figures as STALE.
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
    const asOfSet = views.ledgerAt(set);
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
    const asOfSet = views.ledgerAt(set);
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
