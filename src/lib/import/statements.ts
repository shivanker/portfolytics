/**
 * The statement upload flow (docs/ARCHITECTURE.md "Statement Upload"): one uploaded file,
 * already inflated and decoded (`src/lib/import/upload.ts`), becomes a staged import batch with
 * a preview the user reviews before committing.
 *
 * 1. Choose the format: the user's choice, else the most certain detection.
 * 2. Settle the account. A file that names its account (an Interactive Brokers statement) is
 *    matched to an existing ledger account through the account-identity index of its ledger key,
 *    or creates a new one; it is never merged into another account. A file that does not
 *    (Trading 212, generic CSV) goes to the account the user chose: an existing one by id, or a
 *    new one keyed by the account number the user gave (matched through the same index) or, with
 *    none, by a fresh random key.
 * 3. Store the file verbatim, sealed and compressed, as a raw payload, before any normalized
 *    write. A file that then fails to parse leaves the payload FAILED with the reason.
 * 4. Parse. Rows the format cannot support are held out with reasons. A period total (a figure
 *    the statement gives only for its whole period) is held out when another committed statement
 *    for the same account covers an overlapping but different period, since a total cannot be
 *    split and importing both would count the overlap twice.
 * 5. Run the file's self-check on exactly the rows that will be staged.
 * 6. Classify every row against the ledger (new, duplicate, conflict, invalid) and every piece of
 *    evidence against stored evidence, and stage the batch with its statement summary.
 *
 * Commit and rollback are `commitImportBatch` and `rollbackImportBatch`
 * (`src/lib/ledger/ingestion.ts`). Nothing here logs; errors carry a status and a message about
 * the file's shape, never its content.
 */
import { AccountType, ImportBatchStatus, RawPayloadKind, TransactionSource, type PrismaClient } from "@prisma/client";
import { D, Decimal } from "@/lib/decimal";
import { detectFormats, getFormat, StatementFormatError, type ParsedStatement, type StatementFormat } from "@/lib/import/formats";
import type { SelfCheck } from "@/lib/import/formats/types";
import {
  readStatementSummary,
  ROW_IDENTITY_SINCE,
  STATEMENT_SUMMARY_VERSION,
  type CanonicalAccountJson,
  type StagedEvidence,
  type StatementSummary
} from "@/lib/import/statement-summary";
import { isTimeZone, nextDay } from "@/lib/import/ibkr-statement";
import { overlappingPeriods, PERIOD_TOTAL_LOCATION, stagedUnderEarlierRules } from "@/lib/import/statement-commit";
import { assertLineLimit, MAX_STAGED_IMPORTS, MAX_STATEMENT_ROWS, MAX_STORED_UPLOAD_BYTES, UploadError } from "@/lib/import/upload";
import { ledgerAccountKey } from "@/lib/ledger/accounts";
import { computeDedupKey } from "@/lib/ledger/dedup";
import { createImportPreview, economicDifferences } from "@/lib/ledger/ingestion";
import { institutionNames } from "@/lib/ledger/institutions";
import { classifyStagedEvidence } from "@/lib/ledger/statement-evidence";
import type { CanonicalAccount, CanonicalTransaction } from "@/lib/ledger/types";
import type { VaultContext } from "@/lib/vault/context";
import { CONTRACT_ID_ALIAS_TYPES } from "@/lib/ledger/instruments";
import { findAccountByKey, getAccount, getAccounts, listAccounts } from "@/lib/vault/repos/accounts";
import { countStagedImportBatches, listImportBatches, type VaultImportBatchWithRows } from "@/lib/vault/repos/import-batches";
import type { JsonValue } from "@/lib/vault/repos/json";
import { createRawPayload, failRawPayload, findRawPayloadsByContent, storedRawPayloadBytes, type VaultRawPayloadWithContent } from "@/lib/vault/repos/raw-payloads";
import { accountsHoldingIdentities, getTransaction } from "@/lib/vault/repos/transactions";
import { newRowId } from "@/lib/vault/rows";

/** The account a file belongs to when it does not name one. */
export type AccountRequest =
  | { mode: "existing"; accountId: string }
  | { mode: "new"; institutionSlug?: string; name: string; accountType?: AccountType; currency: string; accountNumber?: string };

export type StatementUpload = {
  content: string;
  fileName: string;
  formatId?: string;
  account?: AccountRequest | null;
  /** The wrapper label for a new account that the file itself names. */
  accountType?: AccountType;
  /** For a format with a default time zone (Interactive Brokers): the zone the file's times are written in. */
  timeZone?: string;
};

/** At most this many rows and held-out rows are listed in a preview (all are counted and staged). */
export const PREVIEW_ROW_LIMIT = 500;

const SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const ACCOUNT_NUMBER = /^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,63}$/;

function bad(message: string, status = 400): UploadError {
  return new UploadError(message, status);
}

function chooseFormat(content: string, fileName: string, formatId: string | undefined): { format: StatementFormat; reason: string } {
  if (formatId) {
    const format = getFormat(formatId);
    if (!format) throw bad("Unknown file format.");
    const detection = format.detect(content, fileName);
    if (!detection) throw bad(`This file does not look like a ${format.label}.`);
    return { format, reason: "Chosen by you." };
  }
  const [best] = detectFormats(content, fileName);
  if (!best) throw bad("This file is not a format the importer reads. Upload a Trading 212 export, an Interactive Brokers activity statement (CSV), or a CSV with date, action, and amount columns.");
  return { format: best.format, reason: best.detection.reason };
}

/** The canonical account for a file that does not name one. */
async function accountForChoice(prisma: PrismaClient, vault: VaultContext, format: StatementFormat, request: AccountRequest | null | undefined): Promise<CanonicalAccount> {
  if (!request) throw bad("Choose the account this file belongs to.");
  if (request.mode === "existing") {
    const account = await getAccount(prisma, vault, request.accountId);
    if (!account) throw bad("That account was not found.", 404);
    if (format.institutionSlug && account.institutionSlug !== format.institutionSlug) {
      throw bad(`A ${format.label} can only be imported into an account at that broker.`);
    }
    const prefix = `${account.institutionSlug}:`;
    if (!account.durableKey.startsWith(prefix)) throw new Error("A stored account key does not start with its institution");
    return {
      institutionSlug: account.institutionSlug,
      durableKey: account.durableKey.slice(prefix.length),
      name: account.name,
      ...(account.currency ? { currency: account.currency } : {})
    };
  }
  const institutionSlug = format.institutionSlug ?? request.institutionSlug ?? "";
  if (!SLUG.test(institutionSlug)) throw bad("Choose the broker for the new account.");
  const name = request.name.trim();
  if (!name || name.length > 100) throw bad("Give the new account a name (at most 100 characters).");
  const currency = request.currency.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw bad("The account currency must be a three-letter code such as GBP.");
  const number = request.accountNumber?.trim();
  if (number && !ACCOUNT_NUMBER.test(number)) throw bad("The account number may use letters, digits, spaces, and . _ / - only.");
  return {
    institutionSlug,
    durableKey: number ? `num:${number}` : `upload:${newRowId()}`,
    name,
    currency,
    ...(request.accountType ? { accountType: request.accountType } : {}),
    ...(number ? { brokerAccountRef: number } : {})
  };
}

/**
 * Refuses a file of a format whose row identities changed (`ROW_IDENTITY_SINCE`) for an account
 * that holds a committed import of such a format staged under the earlier rules: some of the
 * file's rows would get identities the ledger's copies do not have, and be added twice. Rolling
 * those imports back and importing their files again puts the whole account under one set of rules.
 */
async function refuseEarlierIdentityRules(prisma: PrismaClient, vault: VaultContext, format: StatementFormat, account: CanonicalAccount) {
  if (!ROW_IDENTITY_SINCE.has(format.id)) return;
  const key = ledgerAccountKey(account);
  const earlier = (await listImportBatches(prisma, vault)).filter((batch) => {
    if (batch.status !== ImportBatchStatus.COMMITTED) return false;
    const summary = readStatementSummary(batch.statement);
    return summary !== null && stagedUnderEarlierRules(summary) && summary.accounts.some((a) => a.accountKey === key);
  });
  if (earlier.length) {
    throw bad(
      `This account has ${earlier.length === 1 ? "an import" : `${earlier.length} imports`} made before the importer changed how it identifies rows (${earlier
        .map((batch) => batch.filename ?? "unnamed file")
        .join(", ")}). Roll ${earlier.length === 1 ? "it" : "them"} back on the Imports page and import ${earlier.length === 1 ? "that file" : "those files"} again first, so no row is counted twice.`,
      409
    );
  }
}

/**
 * Refuses an upload that would take the user over their storage caps (review 2, finding 8): the
 * bytes of every stored upload, and the number of previews left staged. Checked before the file
 * is stored; the refusal says what can be deleted to make room.
 */
async function refuseOverStorageCaps(prisma: PrismaClient, vault: VaultContext, content: string) {
  if ((await countStagedImportBatches(prisma, vault)) >= MAX_STAGED_IMPORTS) {
    throw bad(
      `You have ${MAX_STAGED_IMPORTS} previews that were never committed. Commit or discard some of them on the Imports page (under "Previews not committed"), then upload again.`,
      409
    );
  }
  const stored = await storedRawPayloadBytes(prisma, vault);
  if (stored + Buffer.byteLength(content, "utf8") > MAX_STORED_UPLOAD_BYTES) {
    const mib = (bytes: number) => Math.ceil(bytes / (1024 * 1024));
    throw bad(
      `Your stored uploads come to ${mib(stored)} MB of the ${mib(MAX_STORED_UPLOAD_BYTES)} MB each account may keep. Delete uploads that were not imported and discard previews you will not commit (both on the Imports page), then upload again.`,
      413
    );
  }
}

function accountJson(account: CanonicalAccount): CanonicalAccountJson {
  return JSON.parse(JSON.stringify(account)) as CanonicalAccountJson;
}

/** Runs the format on stored content with stored options (preview, and replay of a stored upload). */
export function parseWithOptions(format: StatementFormat, content: string, options: StatementSummary["options"]): ParsedStatement {
  return format.parse(content, {
    account: options.account ? ({ ...options.account } as CanonicalAccount) : undefined,
    accountType: (options.accountType ?? undefined) as AccountType | undefined,
    ...(options.timeZone ? { timeZone: options.timeZone } : {})
  });
}

/** The keys two statements may both name one instrument by: its aliases (a broker's own id first), its ISIN, its listing. */
function instrumentKeys(instrument: unknown): string[] {
  if (!instrument || typeof instrument !== "object") return [];
  const value = instrument as { aliases?: unknown; isin?: unknown; symbol?: unknown; exchange?: unknown };
  const keys: string[] = [];
  if (Array.isArray(value.aliases)) {
    for (const alias of value.aliases) {
      const { source, aliasType, aliasValue } = (alias ?? {}) as { source?: unknown; aliasType?: unknown; aliasValue?: unknown };
      if (typeof source === "string" && typeof aliasType === "string" && typeof aliasValue === "string") keys.push(`alias\u0000${source}\u0000${aliasType}\u0000${aliasValue}`);
    }
  }
  if (typeof value.isin === "string" && value.isin) keys.push(`isin\u0000${value.isin.toUpperCase()}`);
  if (!keys.length && typeof value.symbol === "string" && value.symbol) keys.push(`symbol\u0000${value.symbol}\u0000${typeof value.exchange === "string" ? value.exchange : ""}`);
  return keys;
}

/**
 * How a statement's opening differs from the ending evidence of the account's previous statement
 * (cash and positions, each when both sides state it in full), one phrase per difference.
 */
export function openingDifferences(previous: StagedEvidence | undefined, opening: NonNullable<ParsedStatement["openingBalances"]>[number]): string[] {
  if (!previous) return [];
  const differences: string[] = [];
  if (previous.cash && opening.cashComplete) {
    const ended = new Map(previous.cash.map((line) => [line.currency, D(line.balance)]));
    const opens = new Map(opening.cash.map((line) => [line.currency, D(line.balance)]));
    for (const currency of [...new Set([...ended.keys(), ...opens.keys()])].sort()) {
      const end = ended.get(currency) ?? D(0);
      const start = opens.get(currency) ?? D(0);
      if (!end.minus(start).abs().lt("0.000001")) differences.push(`${currency} cash ended at ${end.toFixed()} and opens at ${start.toFixed()}`);
    }
  }
  if (previous.positions && opening.positionsComplete) {
    const unmatched = previous.positions.map((position) => ({ keys: new Set(instrumentKeys(position.instrument)), quantity: D(position.quantity), label: positionLabel(position.instrument) }));
    // The broker's own names for a position first (its aliases, a contract id among them), for
    // every opening position, and only then the ISIN: two lines of one ISIN held side by side
    // would otherwise be paired with each other's endings.
    const ended = new Map<number, (typeof unmatched)[number] | null>();
    const opens = opening.positions.map((position) => instrumentKeys(position.instrument));
    const aliasKeys = (keys: Iterable<string>) => [...keys].filter((key) => key.startsWith("alias\u0000"));
    /** The kinds of alias (source and type) among these keys: `alias`, source, type, value. */
    const aliasKinds = (keys: string[]) => new Set(keys.map((key) => key.split("\u0000").slice(1, 3).join("\u0000")));
    /** The contract ids among these keys, by kind: a broker's exact name for one position. */
    const contractIds = (keys: Iterable<string>) => {
      const byKind = new Map<string, Set<string>>();
      for (const key of aliasKeys(keys)) {
        const [, source, type] = key.split("\u0000");
        if (!CONTRACT_ID_ALIAS_TYPES.has(type)) continue;
        const kind = `${source}\u0000${type}`;
        byKind.set(kind, (byKind.get(kind) ?? new Set()).add(key));
      }
      return byKind;
    };
    /** False when both sides give a contract id of one broker and share none: two positions, whatever else they share (a ticker). */
    const sameContract = (left: Iterable<string>, right: Iterable<string>) => {
      const theirs = contractIds(right);
      return [...contractIds(left)].every(([kind, ids]) => !theirs.has(kind) || [...ids].some((id) => theirs.get(kind)!.has(id)));
    };
    const take = (index: number, keys: string[]) => {
      const found = unmatched.findIndex((entry) => keys.some((key) => entry.keys.has(key)) && sameContract(opens[index], entry.keys));
      if (found === -1) return;
      ended.set(index, unmatched[found]);
      unmatched.splice(found, 1);
    };
    opens.forEach((keys, index) => take(index, aliasKeys(keys)));
    opens.forEach((keys, index) => {
      if (ended.has(index)) return;
      // By the ISIN, but never an ending the broker names by another id of a kind this opening
      // also gives (another contract id): those are two positions, one closed and one opened.
      const kinds = aliasKinds(aliasKeys(keys));
      const found = unmatched.findIndex((entry) => keys.some((key) => entry.keys.has(key)) && ![...aliasKinds(aliasKeys(entry.keys))].some((kind) => kinds.has(kind)));
      if (found === -1) return;
      ended.set(index, unmatched[found]);
      unmatched.splice(found, 1);
    });
    opening.positions.forEach((position, index) => {
      const end = ended.get(index)?.quantity ?? D(0);
      if (!end.eq(D(position.quantity))) differences.push(`${position.label} ended at ${end.toFixed()} and opens at ${D(position.quantity).toFixed()}`);
    });
    for (const entry of unmatched) if (!entry.quantity.isZero()) differences.push(`${entry.label} ended at ${entry.quantity.toFixed()} and opens at 0`);
  }
  return differences;
}

/**
 * A committed statement's ending evidence for an account, when the ledger accepted it (stored, or
 * equal to a set already stored). Evidence that conflicted with a stored set was never stored, so
 * an opening is not compared with it.
 */
function acceptedEvidence(summary: StatementSummary, accountKey: string): StagedEvidence | undefined {
  return summary.evidence.find((ev) => ev.accountKey === accountKey && (ev.result?.disposition === "STORED" || ev.result?.disposition === "DUPLICATE"));
}

function positionLabel(instrument: unknown): string {
  const value = (instrument ?? {}) as { symbol?: unknown; name?: unknown; isin?: unknown };
  return [value.symbol, value.name, value.isin].find((text): text is string => typeof text === "string" && text.length > 0) ?? "a position";
}

function figureJson(check: SelfCheck): NonNullable<StatementSummary["selfCheck"]> {
  return {
    passed: check.passed,
    figures: check.figures.map((figure) => ({
      kind: figure.kind,
      accountKey: figure.accountKey,
      label: figure.label,
      opening: figure.opening.toFixed(),
      computed: figure.computed.toFixed(),
      reported: figure.reported.toFixed(),
      ok: figure.ok
    })),
    problems: check.problems
  };
}

export type PreviewRow = {
  rowNumber: number;
  disposition: string;
  date: string;
  type: string;
  account: string;
  instrument: string | null;
  quantity: string | null;
  price: string | null;
  /** The currency `price` is quoted in when it is not `currency` (a Trading 212 foreign share); null otherwise. */
  priceCurrency: string | null;
  amount: string | null;
  currency: string;
  description: string | null;
  messages: string[];
};

export type StatementPreview = {
  id: string;
  status: ImportBatchStatus;
  fileName: string;
  format: { id: string; label: string; reason: string };
  period: { from: string; to: string } | null;
  /** The zone the file's times were read in, for a format whose times carry no zone (Interactive Brokers); null otherwise. */
  timeZone: string | null;
  accounts: Array<{ name: string; institution: string; accountType: string | null; currency: string | null; status: "existing" | "new"; accountId: string | null }>;
  counts: { rows: number; new: number; duplicate: number; conflict: number; invalid: number; heldOut: number };
  rows: PreviewRow[];
  heldOut: Array<{ location: string; reason: string; text: string }>;
  selfCheck: null | {
    passed: boolean;
    figures: Array<{ kind: "cash" | "position"; account: string; label: string; opening: string; computed: string; reported: string; difference: string; ok: boolean }>;
    problems: string[];
  };
  evidence: Array<{ account: string; asOf: string; positions: number | null; cash: Array<{ currency: string; balance: string }> | null; disposition: string; note: string | null; reason: string | null }>;
  notes: string[];
  warnings: string[];
};

/** Exact decimal text of a staged JSON value, or null. */
function text(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  return D(value as Decimal.Value).toFixed();
}

function instrumentLabel(instrument: unknown): string | null {
  if (!instrument || typeof instrument !== "object") return null;
  const identity = instrument as { symbol?: string; isin?: string; name?: string };
  return identity.symbol ?? identity.isin ?? identity.name ?? null;
}

/**
 * Stages an upload and returns its preview. Refuses (UploadError) before writing anything when
 * the format or the account cannot be settled; after the raw payload is stored, a parse failure
 * marks it FAILED and is refused the same way.
 */
export async function previewStatementUpload(prisma: PrismaClient, vault: VaultContext, upload: StatementUpload): Promise<StatementPreview> {
  // Bounded before anything else reads the text: a file of millions of short lines would exhaust
  // memory in the parser (review 2, finding 1).
  assertLineLimit(upload.content);
  const fileName = upload.fileName.trim().slice(0, 255) || "upload.csv";
  const { format, reason } = chooseFormat(upload.content, fileName, upload.formatId);
  const warnings: string[] = [];
  let chosen: CanonicalAccount | undefined;
  if (format.identifiesAccount) {
    if (upload.account) warnings.push("This file names its own account, so the account you chose was not used.");
  } else {
    chosen = await accountForChoice(prisma, vault, format, upload.account);
  }
  let timeZone: string | null = null;
  if (format.defaultTimeZone) {
    timeZone = upload.timeZone?.trim() || format.defaultTimeZone;
    if (!isTimeZone(timeZone)) throw bad(`"${timeZone.slice(0, 64)}" is not a time zone this importer knows. Choose the zone the statement's times are written in.`);
  }
  const options: StatementSummary["options"] = {
    account: chosen ? accountJson(chosen) : null,
    accountType: format.identifiesAccount ? (upload.accountType ?? null) : null,
    ...(timeZone ? { timeZone } : {})
  };
  if (chosen) await refuseEarlierIdentityRules(prisma, vault, format, chosen);

  await refuseOverStorageCaps(prisma, vault, upload.content);

  // Parsed in memory first (a format is pure), so a file over the row limit is refused before
  // anything is stored (review 2, finding 1). The raw payload is still stored before any
  // normalized write, and a file the format cannot read is stored and marked FAILED with the reason.
  let parsed: ParsedStatement | null = null;
  let failure: unknown = null;
  try {
    parsed = parseWithOptions(format, upload.content, options);
  } catch (error) {
    failure = error;
  }
  if (parsed && parsed.transactions.length + parsed.heldOut.length > MAX_STATEMENT_ROWS) {
    throw bad(`The file has more than ${MAX_STATEMENT_ROWS.toLocaleString("en-GB")} rows. Export a shorter period and upload each file separately.`, 413);
  }
  // A file that names its own account is known only once read; still refused before it is stored.
  if (parsed && format.identifiesAccount) for (const account of parsed.accounts) await refuseEarlierIdentityRules(prisma, vault, format, account);

  const raw = await createRawPayload(prisma, vault, {
    kind: RawPayloadKind.CSV_TEXT,
    provider: format.provider,
    sourceRef: fileName,
    content: upload.content,
    metadata: { format: format.id, options }
  });

  if (!parsed) {
    const expected = failure instanceof StatementFormatError || failure instanceof UploadError;
    await failRawPayload(prisma, vault, raw.id, expected ? (failure as Error).message : "The importer failed while reading the file.");
    // A file the format refuses is the user's to fix (4xx, with the reason); anything else is a
    // defect here and answers 500 without details.
    if (expected) throw bad((failure as Error).message, failure instanceof UploadError ? failure.status : 400);
    throw failure;
  }

  return stageParsed(prisma, vault, { raw, fileName, format, reason, options, parsed, warnings });
}

async function stageParsed(
  prisma: PrismaClient,
  vault: VaultContext,
  input: { raw: VaultRawPayloadWithContent; fileName: string; format: StatementFormat; reason: string; options: StatementSummary["options"]; parsed: ParsedStatement; warnings: string[] }
): Promise<StatementPreview> {
  const { raw, fileName, format, reason, options, parsed, warnings } = input;

  // Accounts: an existing account keeps its own name and wrapper label.
  const existingByKey = new Map<string, Awaited<ReturnType<typeof findAccountByKey>>>();
  for (const account of parsed.accounts) {
    const key = ledgerAccountKey(account);
    const existing = await findAccountByKey(prisma, vault, key);
    existingByKey.set(key, existing);
    if (existing) {
      account.name = existing.name;
      delete account.accountType;
    }
  }

  // A period total overlapping another committed statement's period is held out.
  const heldOut = [...parsed.heldOut];
  let transactions = parsed.transactions;
  if (parsed.period && parsed.periodTotals.length) {
    const period = parsed.period;
    const keys = new Set(parsed.accounts.map(ledgerAccountKey));
    // The commit asks the same question again inside its transaction (`recheckStatementPreview`).
    const committed = (await listImportBatches(prisma, vault, { status: ImportBatchStatus.COMMITTED }))
      .map((batch) => readStatementSummary(batch.statement))
      .filter((summary): summary is StatementSummary => summary !== null);
    const earlier = overlappingPeriods(committed, format.id, keys, period);
    if (earlier.length) {
      const totals = new Set(parsed.periodTotals);
      transactions = transactions.filter((tx) => !totals.has(tx));
      const covered = [...new Set(earlier.map((p) => `${p.from} to ${p.to}`))].sort().join(", ");
      for (const tx of parsed.periodTotals) {
        heldOut.push({
          location: PERIOD_TOTAL_LOCATION,
          reason: `This total covers ${period.from} to ${period.to}, which overlaps a statement already imported for this account (${covered}). A total cannot be split by date, so it is held out rather than counted twice; the self-check shows the difference.`,
          text: `${tx.description ?? tx.type}: ${D(tx.amount as Decimal.Value).toFixed()} ${tx.currency}`
        });
      }
    }
  }

  // An earlier statement of the same account read in another zone: trades near midnight would fall on other days.
  if (format.defaultTimeZone) {
    const zone = options.timeZone ?? format.defaultTimeZone;
    const keys = new Set(parsed.accounts.map(ledgerAccountKey));
    const others = new Set<string>();
    for (const batch of await listImportBatches(prisma, vault)) {
      if (batch.status !== ImportBatchStatus.COMMITTED) continue;
      const summary = readStatementSummary(batch.statement);
      if (!summary || summary.format !== format.id || !summary.accounts.some((account) => keys.has(account.accountKey))) continue;
      const earlier = summary.options.timeZone ?? format.defaultTimeZone;
      if (earlier !== zone) others.add(earlier);
    }
    if (others.size) {
      warnings.push(
        `This statement's times are read in ${zone}, but earlier statements of this account were read in ${[...others].sort().join(", ")}. A trade read in two zones can fall on different days and show as a conflict; use the zone the account's statements are written in.`
      );
    }
  }

  // The account's previous statement must end where this one opens: no days between, and its
  // ending cash and positions (the evidence its summary holds) are this statement's opening.
  if (parsed.period && parsed.openingBalances?.length) {
    const period = parsed.period;
    const committed = (await listImportBatches(prisma, vault))
      .filter((batch) => batch.status === ImportBatchStatus.COMMITTED)
      .map((batch) => readStatementSummary(batch.statement))
      .filter((summary): summary is StatementSummary => summary !== null && summary.format === format.id && summary.period !== null && summary.period.to < period.from);
    for (const opening of parsed.openingBalances) {
      const candidates = committed.filter((summary) => summary.accounts.some((account) => account.accountKey === opening.accountKey));
      const lastEnd = candidates.reduce<string | null>((latest, summary) => (latest === null || summary.period!.to > latest ? summary.period!.to : latest), null);
      // Of the statements ending on that day, the one whose ending evidence the ledger accepted.
      const ending = candidates.filter((summary) => summary.period!.to === lastEnd);
      const previous = ending.find((summary) => acceptedEvidence(summary, opening.accountKey)) ?? ending[0];
      if (!previous?.period) continue;
      const name = parsed.accounts.find((account) => ledgerAccountKey(account) === opening.accountKey)?.name ?? "this account";
      if (nextDay(previous.period.to) !== period.from) {
        warnings.push(
          `The previous statement of "${name}" ends on ${previous.period.to}, but this one starts on ${period.from}, so rows from the days between are missing. Each statement should start the day after the last one ends.`
        );
        continue;
      }
      const differences = openingDifferences(acceptedEvidence(previous, opening.accountKey), opening);
      if (differences.length) {
        warnings.push(
          `This statement does not open where the previous statement of "${name}" (${previous.period.from} to ${previous.period.to}) ended: ${differences.join("; ")}. Check that both files belong to this account and that nothing between them is missing.`
        );
      }
    }
  }

  const check = parsed.check ? parsed.check(transactions) : null;
  const names = new Map(parsed.accounts.map((account) => [ledgerAccountKey(account), account.name]));

  // Evidence, classified against what is stored now.
  const evidence: StagedEvidence[] = [];
  for (const ev of parsed.evidence) {
    const staged: StagedEvidence = {
      accountKey: ledgerAccountKey(ev.account),
      account: accountJson(ev.account),
      asOf: ev.asOf.toISOString(),
      positions: ev.positions ? ev.positions.map((p) => ({ instrument: JSON.parse(JSON.stringify(p.instrument)) as JsonValue, quantity: p.quantity, marketValue: p.marketValue, currency: p.currency })) : null,
      cash: ev.cash,
      ...(ev.note ? { note: ev.note } : {}),
      preview: { disposition: "NEW" }
    };
    staged.preview = await classifyStagedEvidence(prisma, vault, staged);
    evidence.push(staged);
  }

  // Warnings that guard against a doubled or misplaced ledger.
  const sameFile = (await findRawPayloadsByContent(prisma, vault, raw.content)).filter((payload) => payload.id !== raw.id && payload.replayStatus !== "FAILED");
  if (sameFile.length) {
    warnings.push(`You uploaded this exact file before (${sameFile.length === 1 ? "once" : `${sameFile.length} times`}, last on ${sameFile[0].createdAt.toISOString().slice(0, 10)}). Rows the account already has are duplicates and are not added again.`);
  }
  const targetIds = [...existingByKey.values()].filter((a): a is NonNullable<typeof a> => a !== null).map((a) => a.id);
  const keys: string[] = [];
  for (const tx of transactions) {
    try {
      keys.push(computeDedupKey(tx));
    } catch {
      // An unkeyable row is reported as invalid by classification.
    }
  }
  if (parsed.accounts.length === 1 && keys.length) {
    const elsewhere = await accountsHoldingIdentities(prisma, vault, keys, targetIds[0] ?? null);
    if (elsewhere.size) {
      const others = await getAccounts(prisma, vault, [...elsewhere.keys()]);
      for (const other of others) {
        warnings.push(`${elsewhere.get(other.id)} of this file's rows are already in your account "${other.name}". If the file belongs to that account, choose it instead; importing here would count those rows twice.`);
      }
    }
  }
  for (const account of parsed.accounts) {
    const key = ledgerAccountKey(account);
    if (existingByKey.get(key)) continue;
    const opening = parsed.opening.find((entry) => entry.accountKey === key);
    if (opening && (opening.hasCash || opening.hasPositions)) {
      warnings.push(`"${account.name}" is new to your ledger, but this statement opens with existing ${[opening.hasCash ? "cash" : "", opening.hasPositions ? "positions" : ""].filter(Boolean).join(" and ")}. Upload the earlier statements too, or the ledger will not match the broker.`);
    }
    if (format.identifiesAccount) {
      const sameBroker = (await listAccounts(prisma, vault)).filter((a) => a.institutionSlug === account.institutionSlug);
      if (sameBroker.length) {
        warnings.push(`This file creates a new account ("${account.name}"). It is not merged into your other ${sameBroker.length === 1 ? "account" : `${sameBroker.length} accounts`} at this broker, because the file's account number does not match ${sameBroker.length === 1 ? "it" : "them"}.`);
      }
    }
  }

  const summary: StatementSummary = {
    version: STATEMENT_SUMMARY_VERSION,
    format: format.id,
    options,
    period: parsed.period,
    accounts: parsed.accounts.map((account) => ({
      accountKey: ledgerAccountKey(account),
      name: account.name,
      institutionSlug: account.institutionSlug,
      existingAccountId: existingByKey.get(ledgerAccountKey(account))?.id ?? null
    })),
    heldOut,
    stagedPeriodTotals: parsed.periodTotals.filter((tx) => transactions.includes(tx)).length,
    notes: parsed.notes,
    warnings,
    selfCheck: check ? figureJson(check) : null,
    evidence
  };

  const batch = await createImportPreview({
    prisma,
    vault,
    filename: fileName,
    rawPayloadId: raw.id,
    provider: format.provider,
    source: TransactionSource.CSV,
    transactions,
    statement: summary as unknown as JsonValue,
    heldOutCount: heldOut.length
  });

  return presentPreview(prisma, vault, batch, { label: format.label, reason, names });
}

/** The preview the form shows, from a staged batch: decimals as exact strings, at most `PREVIEW_ROW_LIMIT` rows listed. */
async function presentPreview(
  prisma: PrismaClient,
  vault: VaultContext,
  batch: VaultImportBatchWithRows,
  extra: { label: string; reason: string; names: Map<string, string> }
): Promise<StatementPreview> {
  const summary = readStatementSummary(batch.statement)!;
  const institutions = await institutionNames(prisma, summary.accounts.map((a) => a.institutionSlug));
  const existing = new Map((await getAccounts(prisma, vault, summary.accounts.map((a) => a.existingAccountId).filter((id): id is string => id !== null))).map((a) => [a.id, a]));
  const accountName = (key: string) => extra.names.get(key) ?? summary.accounts.find((a) => a.accountKey === key)?.name ?? key;

  const priority: Record<string, number> = { CONFLICT: 0, INVALID: 1, NEW: 2, DUPLICATE: 3 };
  const listed = [...batch.rows].sort((a, b) => priority[a.disposition] - priority[b.disposition] || a.rowNumber - b.rowNumber).slice(0, PREVIEW_ROW_LIMIT);
  const rows: PreviewRow[] = [];
  for (const row of listed.sort((a, b) => a.rowNumber - b.rowNumber)) {
    const tx = row.canonical as unknown as CanonicalTransaction & { tradeDate: string; account: CanonicalAccount };
    let messages: string[] = [];
    if (row.disposition === "INVALID") messages = (row.errors as string[] | null) ?? [];
    if (row.disposition === "DUPLICATE" && !row.transactionId) messages = ["Repeats an earlier row of this file with the same identity, so it is not added twice."];
    if (row.disposition === "CONFLICT" && !row.transactionId) {
      messages = ((row.errors as string[] | null) ?? []).map((field) => `${field} differs from an earlier row of this file with the same identity`);
    }
    if (row.disposition === "CONFLICT" && row.transactionId) {
      const ledger = await getTransaction(prisma, vault, row.transactionId);
      const revived = { ...tx, tradeDate: new Date(tx.tradeDate), settleDate: tx.settleDate ? new Date(tx.settleDate as unknown as string) : undefined } as CanonicalTransaction;
      messages = ledger
        ? economicDifferences(ledger, revived).map((d) => `${d.field}: the ledger has ${d.ledger || "nothing"}, the file has ${d.file || "nothing"}`)
        : [];
      const fields = (row.errors as string[] | null) ?? [];
      if (fields.includes("instrumentId")) messages.push("instrument: the file names a different instrument than the ledger row");
      if (!messages.length) messages = fields.map((field) => `${field} differs from the ledger`);
    }
    rows.push({
      rowNumber: row.rowNumber,
      disposition: row.disposition,
      date: tx.tradeDate,
      type: tx.type,
      account: accountName(ledgerAccountKey(tx.account)),
      instrument: instrumentLabel(tx.instrument),
      quantity: text(tx.quantity),
      price: text(tx.price),
      priceCurrency: tx.priceCurrency ?? null,
      amount: text(tx.amount),
      currency: tx.currency,
      description: tx.description ?? null,
      messages
    });
  }

  return {
    id: batch.id,
    status: batch.status,
    fileName: batch.filename ?? "",
    format: { id: summary.format, label: extra.label, reason: extra.reason },
    period: summary.period,
    timeZone: summary.options.timeZone ?? null,
    accounts: summary.accounts.map((account) => {
      const stored = account.existingAccountId ? existing.get(account.existingAccountId) : undefined;
      const staged = summary.options.account;
      return {
        name: account.name,
        institution: institutions.get(account.institutionSlug) ?? account.institutionSlug,
        accountType: stored?.accountType ?? (staged?.accountType ?? summary.options.accountType ?? null),
        currency: stored?.currency ?? summary.evidence.find((e) => e.accountKey === account.accountKey)?.account.currency ?? staged?.currency ?? null,
        status: stored ? "existing" : "new",
        accountId: stored?.id ?? null
      };
    }),
    counts: {
      rows: batch.rowCount,
      new: batch.insertedCount,
      duplicate: batch.duplicateCount,
      conflict: batch.conflictCount,
      invalid: batch.errorCount,
      heldOut: batch.heldOutCount
    },
    rows,
    heldOut: summary.heldOut.slice(0, PREVIEW_ROW_LIMIT),
    selfCheck: summary.selfCheck
      ? {
          passed: summary.selfCheck.passed,
          figures: summary.selfCheck.figures.map((figure) => ({
            kind: figure.kind,
            account: accountName(figure.accountKey),
            label: figure.label,
            opening: figure.opening,
            computed: figure.computed,
            reported: figure.reported,
            difference: new Decimal(figure.computed).minus(figure.reported).toFixed(),
            ok: figure.ok
          })),
          problems: summary.selfCheck.problems
        }
      : null,
    evidence: summary.evidence.map((ev) => ({
      account: accountName(ev.accountKey),
      asOf: ev.asOf,
      positions: ev.positions ? ev.positions.length : null,
      cash: ev.cash,
      disposition: ev.preview.disposition,
      note: ev.note ?? null,
      reason: ev.preview.reason ?? null
    })),
    notes: summary.notes,
    warnings: summary.warnings
  };
}

/**
 * Replays a stored upload: re-runs its format on the raw payload's content with the options
 * recorded at upload, and says whether that gives exactly the canonical rows the batch staged.
 * Read-only.
 */
export function replayStoredUpload(content: string, summary: StatementSummary, stagedRows: JsonValue[]): { matches: boolean; rows: number } {
  const format = getFormat(summary.format);
  if (!format) throw new Error("The batch's format is no longer registered");
  const parsed = parseWithOptions(format, content, summary.options);
  const heldTotals = new Set(summary.heldOut.filter((row) => row.location === PERIOD_TOTAL_LOCATION).map((row) => row.text));
  const rows = parsed.transactions.filter(
    (tx) => !(parsed.periodTotals.includes(tx) && heldTotals.has(`${tx.description ?? tx.type}: ${D(tx.amount as Decimal.Value).toFixed()} ${tx.currency}`))
  );
  const normalise = (value: unknown) => JSON.stringify(value, (_key, v) => (v instanceof Date ? v.toISOString() : v));
  const fresh = rows.map((tx) => {
    const account = { ...tx.account };
    const staged = summary.accounts.find((a) => a.accountKey === ledgerAccountKey(account));
    if (staged?.existingAccountId) {
      account.name = staged.name;
      delete account.accountType;
    }
    return { ...tx, account };
  });
  const matches =
    fresh.length === stagedRows.length &&
    fresh.every((tx, index) => {
      const staged = stagedRows[index] as Record<string, unknown>;
      const keys = ["type", "currency", "externalId", "stableRowKey", "description"] as const;
      return (
        keys.every((key) => (tx[key] ?? null) === (staged[key] ?? null)) &&
        tx.tradeDate.toISOString() === staged.tradeDate &&
        text(tx.amount) === text(staged.amount) &&
        text(tx.quantity) === text(staged.quantity) &&
        text(tx.price) === text(staged.price) &&
        normalise(tx.account) === normalise(staged.account) &&
        normalise(tx.instrument ?? null) === normalise(staged.instrument ?? null)
      );
    });
  return { matches, rows: fresh.length };
}
