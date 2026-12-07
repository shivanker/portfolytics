/**
 * The signed-in user's own data, decrypted for them: `GET /api/export` (docs/ARCHITECTURE.md
 * "User Export"). It is their data, so the export is complete and lossless rather than a
 * summary: everything they uploaded, verbatim, and everything the ledger was built from, so
 * the ledger can be audited or rebuilt elsewhere. It is read only through the vault
 * repositories and sent with `Cache-Control: private, no-store`.
 *
 * It is streamed: `streamUserExport` writes the document piece by piece, reading the ledger,
 * import rows, and evidence a page at a time and the uploads one at a time, so no request holds
 * the whole export in memory and the response is not subject to the platform's 4.5 MB limit on
 * a buffered body. The text is exactly `JSON.stringify(document, null, 2)` of the document
 * below (`src/lib/export/json-stream.ts`). It is not a point-in-time snapshot: a ledger change
 * made while the download runs may show in the later sections only.
 *
 * Shape (`format: "portfolytics.export/v1"`). Money, quantities, prices, and rates are exact
 * decimal strings; times are ISO 8601 strings.
 *
 * - `user`: id, email, base currency, role, creation time. `settings`: analytics preferences.
 * - `movedAt` and `note`, only for a user who has moved to the new version: when, and that these
 *   are the records as of the move.
 * - `accounts`: every account (name, type, currency, ledger key, external ids, institution).
 * - `transactions`: the whole ledger by trade date and then id, each with its account id, batch and raw
 *   payload links, dedupe key, and every economic field.
 * - `rawPayloads`: every stored upload and evidence document with its content exactly as
 *   received, its SHA-256, provider, source reference, metadata, and processing status.
 * - `importBatches`: every batch with its rows (canonical row, disposition, errors or conflict
 *   fields, dedupe key, linked transaction) and, for an uploaded statement, its statement
 *   summary (format and options, held-out rows with reasons, self-check, evidence outcomes).
 * - `brokerEvidence`: every snapshot set with its positions and cash balances.
 * - `reconciliationRuns`: the stored runs (the newest 20), each item naming its evidence set.
 * - `classificationOverrides`: the user's per-instrument overrides.
 * - `listingChoices`: how the user chose to price an instrument: a listing (provider and
 *   symbol, how it was found, and their own price check when chosen) or no market price, with
 *   when and the revision. A choice of an instrument the ledger no longer holds is included.
 * - `transferDecisions`: the user's decisions about transfers between their own accounts, in the
 *   order made: each link or dismissal with both rows' account id and dedupe key, and the trade
 *   date, currency, and amount each row had when the decision was made.
 * - `instruments` and `aliases`: the shared catalogue rows the above refer to.
 *
 * Not included: the valuation snapshot (a derived cache, rebuilt from the above and shared
 * market data), key material of any kind, and sign-in throttling state.
 */
import type { PrismaClient } from "@prisma/client";
import { arrayText, coalesce, objectText, streamed, type Member } from "@/lib/export/json-stream";
import { accountView } from "@/lib/ledger/accounts";
import { institutionName, institutionNames } from "@/lib/ledger/institutions";
import type { VaultContext } from "@/lib/vault/context";
import { listAccounts } from "@/lib/vault/repos/accounts";
import { pageSnapshotSets } from "@/lib/vault/repos/broker-evidence";
import { listClassifications } from "@/lib/vault/repos/classifications";
import { listImportBatches, pageImportRows } from "@/lib/vault/repos/import-batches";
import { listListingChoices } from "@/lib/vault/repos/listing-choices";
import { getRawPayloadWithContent, listRawPayloadIds } from "@/lib/vault/repos/raw-payloads";
import { listReconciliationRuns } from "@/lib/vault/repos/reconciliation-runs";
import { pageLedger, type LedgerCursor } from "@/lib/vault/repos/transactions";
import { listTransferDecisions } from "@/lib/vault/repos/transfer-decisions";

export const USER_EXPORT_FORMAT = "portfolytics.export/v1";

export type UserExportOptions = {
  /** Rows read per query from the ledger, a batch's rows, and the evidence (default 500). */
  pageSize?: number;
  /** Pieces are joined into chunks of at least this many characters (default 64 KiB). */
  chunkChars?: number;
  now?: () => Date;
};

const DEFAULT_PAGE_SIZE = 500;
const DEFAULT_CHUNK_CHARS = 64 * 1024;

/** Drops the owner id the repositories return on every row (the export names the user once). */
function withoutOwner<T extends { userId: string }>(row: T): Omit<T, "userId"> {
  const { userId: _userId, ...rest } = row;
  void _userId;
  return rest;
}

/**
 * The export's text, in pieces. Nothing is read until the first piece is asked for, and each
 * section is read only when the writer reaches it.
 */
export function streamUserExport(prisma: PrismaClient, vault: VaultContext, options: UserExportOptions = {}): AsyncGenerator<string> {
  const pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
  const now = options.now ?? (() => new Date());
  const userId = vault.userId;
  // The catalogue rows everything refers to, gathered as the sections stream past.
  const instrumentIds = new Set<string>();

  async function* ledger() {
    const instrumentIndexes = new Map<string, string>();
    let cursor: LedgerCursor | null = null;
    for (;;) {
      const page = await pageLedger(prisma, vault, cursor, pageSize, instrumentIndexes);
      for (const tx of page) {
        if (tx.instrumentId) instrumentIds.add(tx.instrumentId);
        yield withoutOwner(tx);
      }
      if (page.length < pageSize) return;
      const last = page[page.length - 1];
      cursor = { tradeDate: last.tradeDate, id: last.id };
    }
  }

  async function* rawPayloads() {
    for (const id of await listRawPayloadIds(prisma, vault)) {
      // One upload at a time; a payload deleted since the list was read is left out.
      const payload = await getRawPayloadWithContent(prisma, vault, id);
      if (payload) yield withoutOwner(payload);
    }
  }

  async function* batchRows(batchId: string) {
    let after: number | null = null;
    for (;;) {
      const page = await pageImportRows(prisma, vault, batchId, after, pageSize);
      yield* page;
      if (page.length < pageSize) return;
      after = page[page.length - 1].rowNumber;
    }
  }

  async function* importBatches() {
    for (const batch of await listImportBatches(prisma, vault, { oldestFirst: true })) {
      const members: Member[] = [...Object.entries(withoutOwner(batch)), ["rows", streamed((depth) => arrayText(batchRows(batch.id), depth))]];
      yield streamed((depth) => objectText(members, depth));
    }
  }

  async function* evidence() {
    let cursor: { createdAt: Date; id: string } | null = null;
    for (;;) {
      const page = await pageSnapshotSets(prisma, vault, cursor, pageSize);
      for (const set of page) {
        for (const position of set.positions) instrumentIds.add(position.instrumentId);
        yield withoutOwner(set);
      }
      if (page.length < pageSize) return;
      const last = page[page.length - 1];
      cursor = { createdAt: last.createdAt, id: last.id };
    }
  }

  async function* members(): AsyncGenerator<Member> {
    yield ["format", USER_EXPORT_FORMAT];
    yield ["exportedAt", now().toISOString()];
    const { docMigratedAt, ...user } = (await prisma.user.findUnique({ where: { id: userId }, select: { id: true, email: true, baseCurrency: true, role: true, createdAt: true, docMigratedAt: true } })) ?? { docMigratedAt: null };
    yield ["user", "id" in user ? user : null];
    // A user who has moved to the new version gets this release's records as they were at the
    // move, labelled as such (docs/simplification/IMPLEMENTATION.md R2); nothing is added for others.
    if (docMigratedAt) {
      yield ["movedAt", docMigratedAt.toISOString()];
      yield ["note", `records as of your move on ${docMigratedAt.toISOString().slice(0, 10)}; later changes are in the new version`];
    }
    const settings = await prisma.userAnalyticsSettings.findUnique({
      where: { userId },
      select: { timeZone: true, concentrationThreshold: true, defaultBenchmarkId: true, updatedAt: true }
    });
    yield ["settings", settings ? { ...settings, concentrationThreshold: settings.concentrationThreshold.toString() } : null];
    const accounts = await listAccounts(prisma, vault);
    const names = await institutionNames(prisma, accounts.map((account) => account.institutionSlug));
    yield ["accounts", accounts.map((account) => ({ ...accountView(account), institution: { slug: account.institutionSlug, name: institutionName(names, account.institutionSlug) } }))];
    yield ["transactions", streamed((depth) => arrayText(ledger(), depth))];
    yield ["rawPayloads", streamed((depth) => arrayText(rawPayloads(), depth))];
    yield ["importBatches", streamed((depth) => arrayText(importBatches(), depth))];
    yield ["brokerEvidence", streamed((depth) => arrayText(evidence(), depth))];
    // At most `RECONCILIATION_RUNS_KEPT` runs, so they are read whole.
    const runs = await listReconciliationRuns(prisma, vault);
    for (const run of runs) for (const item of run.items) if (item.instrumentId) instrumentIds.add(item.instrumentId);
    yield ["reconciliationRuns", runs.map(withoutOwner)];
    const classifications = await listClassifications(prisma, vault);
    for (const override of classifications) instrumentIds.add(override.instrumentId);
    yield ["classificationOverrides", classifications];
    // One per instrument at most, so they are read whole.
    const listingChoices = await listListingChoices(prisma, vault);
    for (const choice of listingChoices) instrumentIds.add(choice.instrumentId);
    yield ["listingChoices", listingChoices];
    // One small record per decision, at most one link per ledger row, so they are read whole.
    yield ["transferDecisions", (await listTransferDecisions(prisma, vault)).map(withoutOwner)];
    const ids = [...instrumentIds];
    yield ["instruments", ids.length ? await prisma.instrument.findMany({ where: { id: { in: ids } }, orderBy: { id: "asc" } }) : []];
    yield ["aliases", ids.length ? await prisma.instrumentAlias.findMany({ where: { instrumentId: { in: ids } }, orderBy: { id: "asc" } }) : []];
  }

  return coalesce(objectText(members(), 0), options.chunkChars ?? DEFAULT_CHUNK_CHARS);
}
