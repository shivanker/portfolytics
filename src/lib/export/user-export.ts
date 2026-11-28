/**
 * The signed-in user's own data, decrypted for them: `GET /api/export` (docs/ARCHITECTURE.md
 * "User Export"). It is their data, so the export is complete and lossless rather than a
 * summary: everything they uploaded, verbatim, and everything the ledger was built from, so
 * the ledger can be audited or rebuilt elsewhere. It is assembled in one request, only through
 * the vault repositories, and sent with `Cache-Control: private, no-store`.
 *
 * Shape (`format: "portfolytics.export/v1"`). Money, quantities, prices, and rates are exact
 * decimal strings; times are ISO 8601 strings.
 *
 * - `user`: id, email, base currency, role, creation time. `settings`: analytics preferences.
 * - `accounts`: every account (name, type, currency, ledger key, external ids, institution).
 * - `transactions`: the whole ledger in ledger order, each with its account id, batch and raw
 *   payload links, dedupe key, and every economic field.
 * - `rawPayloads`: every stored upload and evidence document with its content exactly as
 *   received, its SHA-256, provider, source reference, metadata, and processing status.
 * - `importBatches`: every batch with its rows (canonical row, disposition, errors or conflict
 *   fields, dedupe key, linked transaction) and, for an uploaded statement, its statement
 *   summary (format and options, held-out rows with reasons, self-check, evidence outcomes).
 * - `brokerEvidence`: every snapshot set with its positions and cash balances.
 * - `reconciliationRuns`: the stored runs (the newest 20), each item naming its evidence set.
 * - `classificationOverrides`: the user's per-instrument overrides.
 * - `instruments` and `aliases`: the shared catalogue rows the above refer to.
 *
 * Not included: the valuation snapshot (a derived cache, rebuilt from the above and shared
 * market data), key material of any kind, and sign-in throttling state.
 */
import type { PrismaClient } from "@prisma/client";
import { accountView } from "@/lib/ledger/accounts";
import { institutionName, institutionNames } from "@/lib/ledger/institutions";
import type { VaultContext } from "@/lib/vault/context";
import { listAccounts } from "@/lib/vault/repos/accounts";
import { listSnapshotSets } from "@/lib/vault/repos/broker-evidence";
import { listClassifications } from "@/lib/vault/repos/classifications";
import { listImportBatchesWithRows } from "@/lib/vault/repos/import-batches";
import { listRawPayloadsWithContent } from "@/lib/vault/repos/raw-payloads";
import { listReconciliationRuns } from "@/lib/vault/repos/reconciliation-runs";
import { listLedger } from "@/lib/vault/repos/transactions";

export const USER_EXPORT_FORMAT = "portfolytics.export/v1";

/** Drops the owner id the repositories return on every row (the export names the user once). */
function withoutOwner<T extends { userId: string }>(row: T): Omit<T, "userId"> {
  const { userId: _userId, ...rest } = row;
  void _userId;
  return rest;
}

export async function buildUserExport(prisma: PrismaClient, vault: VaultContext) {
  const userId = vault.userId;
  const [user, settings, accounts, ledger, rawPayloads, importBatches, evidence, reconciliationRuns, classifications] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { id: true, email: true, baseCurrency: true, role: true, createdAt: true } }),
    prisma.userAnalyticsSettings.findUnique({
      where: { userId },
      select: { timeZone: true, concentrationThreshold: true, defaultBenchmarkId: true, updatedAt: true }
    }),
    listAccounts(prisma, vault),
    listLedger(prisma, vault),
    listRawPayloadsWithContent(prisma, vault),
    listImportBatchesWithRows(prisma, vault),
    listSnapshotSets(prisma, vault),
    listReconciliationRuns(prisma, vault),
    listClassifications(prisma, vault)
  ]);

  // The catalogue rows everything above refers to (shared reference data).
  const instrumentIds = new Set<string>();
  for (const tx of ledger) if (tx.instrumentId) instrumentIds.add(tx.instrumentId);
  for (const set of evidence) for (const position of set.positions) instrumentIds.add(position.instrumentId);
  for (const run of reconciliationRuns) for (const item of run.items) if (item.instrumentId) instrumentIds.add(item.instrumentId);
  for (const override of classifications) instrumentIds.add(override.instrumentId);
  const ids = [...instrumentIds];
  const [instruments, aliases, names] = await Promise.all([
    ids.length ? prisma.instrument.findMany({ where: { id: { in: ids } }, orderBy: { id: "asc" } }) : Promise.resolve([]),
    ids.length ? prisma.instrumentAlias.findMany({ where: { instrumentId: { in: ids } }, orderBy: { id: "asc" } }) : Promise.resolve([]),
    institutionNames(prisma, accounts.map((account) => account.institutionSlug))
  ]);

  return {
    format: USER_EXPORT_FORMAT,
    exportedAt: new Date().toISOString(),
    user,
    settings: settings ? { ...settings, concentrationThreshold: settings.concentrationThreshold.toString() } : null,
    accounts: accounts.map((account) => ({ ...accountView(account), institution: { slug: account.institutionSlug, name: institutionName(names, account.institutionSlug) } })),
    transactions: ledger.map(withoutOwner),
    rawPayloads: rawPayloads.map(withoutOwner),
    importBatches: importBatches.map(withoutOwner),
    brokerEvidence: evidence.map(withoutOwner),
    reconciliationRuns: reconciliationRuns.map(withoutOwner),
    classificationOverrides: classifications,
    instruments,
    aliases
  };
}
