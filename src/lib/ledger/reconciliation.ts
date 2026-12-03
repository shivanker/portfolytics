import type { PrismaClient } from "@prisma/client";
import { ReconciliationItemKind, ReconciliationStatus } from "@prisma/client";
import { D, Decimal, isEffectivelyZero } from "@/lib/decimal";
import { withAccounts } from "@/lib/ledger/accounts";
import { getLedgerHoldings } from "@/lib/ledger/holdings";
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
};

export async function runReconciliation(prisma: PrismaClient, vault: VaultContext) {
  const ledger = await getLedgerHoldings(prisma, vault);
  // Newest complete set per account, positions and cash chosen independently, on the
  // authenticated as-of time (then creation time, then id). Accounts in id order.
  const byAccount = (sets: Map<string, VaultSnapshotSet>) => [...sets.values()].sort((a, b) => (a.accountId < b.accountId ? -1 : a.accountId > b.accountId ? 1 : 0));
  const [positionSets, cashSets] = await Promise.all([latestCompleteSets(prisma, vault, "positions"), latestCompleteSets(prisma, vault, "cash")]);
  const latestPositionSets = byAccount(positionSets);
  const latestCashSets = byAccount(cashSets);

  const items: ReconciliationDraft[] = [];
  const positionSetsByAccount = new Map(
    latestPositionSets.map((set) => [set.accountId, set])
  );
  const cashSetsByAccount = new Map(latestCashSets.map((set) => [set.accountId, set]));

  for (const set of latestPositionSets) {
    const ledgerByInstrument = new Map(
      ledger.holdings
        .filter((holding) => holding.accountId === set.accountId)
        .map((holding) => [holding.instrumentId, holding])
    );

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
    const ledgerByCurrency = new Map(
      ledger.cash
        .filter((cash) => cash.accountId === set.accountId)
        .map((cash) => [cash.currency, cash])
    );

    for (const broker of set.cashBalances) {
      const ledgerCash = ledgerByCurrency.get(broker.currency);
      ledgerByCurrency.delete(broker.currency);
      const ledgerAmount = ledgerCash?.balance ?? new Decimal(0);
      const brokerAmount = D(broker.balance);
      const deltaAmount = ledgerAmount.minus(brokerAmount);
      items.push({
        accountId: set.accountId,
        brokerSnapshotSetId: set.id,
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
