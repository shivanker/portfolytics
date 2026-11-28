/**
 * The vault manifest: the privacy class of every stored field of every Prisma model
 * (docs/PRIVACY_MODEL.md "Three classes of data" and "Guardrail tests"). The manifest test
 * reads `prisma/schema.prisma` and fails when a field is missing here, when an entry names a
 * field the schema does not have, or when a class does not fit its column type.
 *
 * Classes:
 *
 * - `shared`: shared reference data with no user id (the model is shared as a whole).
 * - `metadata`: plaintext on a private row because the database must filter, order, join, or
 *   enforce uniqueness on it. Every metadata field records why.
 * - `index`: a blind index (`src/lib/vault/indexes.ts`), stable for one user only.
 * - `private`: ciphertext. On a converted model, a `Bytes` column sealed by its repository;
 *   `sealed` lists what the payload holds. On `User`, the wrapped keys (ciphertext under a key
 *   only the user's password or recovery code opens).
 * - `notYetEncrypted`: a private model WP5b converts. Listed so the gap is visible, not
 *   hidden; 5b removes the class.
 *
 * A new field is private unless there is a recorded reason for it not to be.
 */

export type FieldClass = "shared" | "metadata" | "index" | "private" | "notYetEncrypted";

export type FieldEntry =
  | { readonly class: "shared" }
  | { readonly class: "metadata"; readonly reason: string }
  | { readonly class: "index"; readonly reason: string }
  | { readonly class: "private"; readonly sealed?: readonly string[]; readonly reason?: string }
  | { readonly class: "notYetEncrypted" };

/** How a model is held: shared reference data, a private model, or one 5b still has to convert. */
export type ModelKind = "shared" | "private" | "notYetEncrypted";

export interface ModelEntry {
  readonly kind: ModelKind;
  readonly reason?: string;
  readonly fields: Readonly<Record<string, FieldEntry>>;
}

const shared = { class: "shared" } as const;
const pending = { class: "notYetEncrypted" } as const;
const metadata = (reason: string) => ({ class: "metadata", reason }) as const;
const index = (reason: string) => ({ class: "index", reason }) as const;
const sealedColumn = (...sealed: string[]) => ({ class: "private", sealed }) as const;

const ROW_ID = metadata("row id: joins and the additional authenticated data");
const OWNER = metadata("owning user: scopes every query");
const CREATED = metadata("timestamp: ordering and the valuation fingerprint");
const UPDATED = metadata("timestamp: the valuation fingerprint");

function sharedModel(reason: string, fields: string[]): ModelEntry {
  return { kind: "shared", reason, fields: Object.fromEntries(fields.map((field) => [field, shared])) };
}

function pendingModel(fields: string[]): ModelEntry {
  return { kind: "notYetEncrypted", fields: Object.fromEntries(fields.map((field) => [field, pending])) };
}

export const VAULT_MANIFEST: Readonly<Record<string, ModelEntry>> = {
  // ---------------------------------------------------------------------------------------
  // Users and preferences
  // ---------------------------------------------------------------------------------------
  User: {
    kind: "private",
    reason: "the account row: identity, preferences, and key material that opens nothing without the user's secret",
    fields: {
      id: ROW_ID,
      email: metadata("sign-in lookup"),
      role: metadata("authorisation"),
      baseCurrency: metadata("display preference"),
      createdAt: CREATED,
      updatedAt: UPDATED,
      kdfSalt: metadata("public scrypt salt"),
      kdfParams: metadata("public scrypt parameters"),
      authVerifierHash: metadata("hash of the auth verifier: checks a password, opens nothing"),
      passwordWrappedDataKey: { class: "private", reason: "the data key wrapped under the password" },
      recoverySalt: metadata("public HKDF salt for the recovery key"),
      recoveryWrappedDataKey: { class: "private", reason: "the data key wrapped under the recovery code" },
      publicKey: metadata("X25519 public key"),
      wrappedPrivateKey: { class: "private", reason: "the X25519 private key wrapped under a data-key subkey" },
      sessionEpoch: metadata("signs out every session when bumped"),
      debugUntil: metadata("the user's time-boxed debug window"),
      signInFailures: metadata("sign-in throttling"),
      signInBlockedUntil: metadata("sign-in throttling"),
      knownDeviceSignInFailures: metadata("sign-in throttling"),
      knownDeviceBlockedUntil: metadata("sign-in throttling")
    }
  },
  UserAnalyticsSettings: {
    kind: "private",
    reason: "display preferences, metadata under the privacy model",
    fields: {
      userId: OWNER,
      timeZone: metadata("display preference"),
      defaultBenchmarkId: metadata("display preference"),
      concentrationThreshold: metadata("display preference"),
      updatedAt: UPDATED
    }
  },

  // ---------------------------------------------------------------------------------------
  // Ledger (converted by WP5a, table by table)
  // ---------------------------------------------------------------------------------------
  Account: {
    kind: "private",
    reason: "a user's broker account (src/lib/vault/repos/accounts.ts)",
    fields: {
      id: ROW_ID,
      userId: OWNER,
      identityIndex: index("account-identity of the ledger account key: one ledger account per real account (unique per user)"),
      payload: sealedColumn("institutionSlug", "name", "accountType", "currency", "durableKey", "externalId", "brokerAccountRef"),
      isActive: metadata("status: archived accounts are listed last"),
      createdAt: CREATED,
      updatedAt: UPDATED
    }
  },
  RawPayload: {
    kind: "private",
    reason: "an upload or evidence document kept verbatim (src/lib/vault/repos/raw-payloads.ts)",
    fields: {
      id: ROW_ID,
      userId: OWNER,
      kind: metadata("enum kind: which import source a payload may back"),
      replayStatus: metadata("status: claimed exactly once, atomically"),
      sizeBytes: metadata("size (a residual leak the privacy model accepts)"),
      contentIndex: index("content-identity of the SHA-256: the same file uploaded twice"),
      content: sealedColumn("content (compressed)"),
      payload: sealedColumn("kind (authenticated copy)", "provider", "sourceRef", "sha256", "metadata"),
      errorMessage: sealedColumn("errorMessage"),
      createdAt: CREATED
    }
  },
  ImportBatch: {
    kind: "private",
    reason: "one import of one raw payload (src/lib/vault/repos/import-batches.ts)",
    fields: {
      id: ROW_ID,
      userId: OWNER,
      rawPayloadId: metadata("link to the user's own raw payload; unique, so each batch owns exactly one"),
      status: metadata("status: staged, committed, rolled back"),
      source: metadata("enum source: which raw payload kind backs the batch"),
      payload: sealedColumn("filename", "source (authenticated copy)", "rawPayloadId (authenticated copy)"),
      rowCount: metadata("count"),
      insertedCount: metadata("count"),
      skippedCount: metadata("count"),
      duplicateCount: metadata("count"),
      conflictCount: metadata("count"),
      errorCount: metadata("count"),
      committedAt: metadata("timestamp"),
      rolledBackAt: metadata("timestamp"),
      createdAt: CREATED,
      updatedAt: UPDATED
    }
  },
  ImportRow: {
    kind: "private",
    reason: "one parsed row of an import batch (src/lib/vault/repos/import-batches.ts); sealed under the batch owner's id",
    fields: {
      id: ROW_ID,
      importBatchId: metadata("link to the user's own batch"),
      rowNumber: metadata("ordering within the batch; unique per batch"),
      disposition: metadata("status: new, duplicate, conflict, invalid"),
      transactionId: metadata("link to the user's own transaction it inserted or matched"),
      payload: sealedColumn("canonical", "errors", "dedupKey", "importBatchId, rowNumber, disposition (authenticated copies)"),
      createdAt: CREATED
    }
  },
  Transaction: {
    kind: "private",
    reason: "a ledger transaction (src/lib/vault/repos/transactions.ts)",
    fields: {
      id: ROW_ID,
      userId: OWNER,
      accountId: metadata("link to the user's own account: scoping and ledger order"),
      importBatchId: metadata("provenance link to the user's own batch; rollback deletes by it"),
      rawPayloadId: metadata("provenance link to the user's own raw payload"),
      source: metadata("enum source"),
      type: metadata("transaction type (the activity pattern is a residual leak the privacy model accepts)"),
      tradeDate: metadata("trade date: ledger order and paging"),
      importIdentity: index("import-identity of the dedupe key: a repeated import adds nothing (unique per user and account)"),
      instrumentIndex: index("instrument: filter a user's rows by instrument"),
      payload: sealedColumn(
        "instrumentId", "currency", "quantity", "price", "amount", "fees", "taxes", "fxRate", "settleDate", "externalId", "description", "metadata",
        "dedupKey", "accountId, type, tradeDate, source (authenticated copies)"
      ),
      createdAt: CREATED,
      updatedAt: UPDATED
    }
  },

  BrokerSnapshotSet: {
    kind: "private",
    reason: "one broker report for one account: reconciliation evidence (src/lib/vault/repos/broker-evidence.ts)",
    fields: {
      id: ROW_ID,
      userId: OWNER,
      accountId: metadata("link to the user's own account: newest evidence per account"),
      rawPayloadId: metadata("provenance link to the user's own raw payload; each payload backs at most one report per account and time"),
      source: metadata("enum source: which raw payload kind backs the report"),
      asOf: metadata("snapshot as-of time: newest evidence per account"),
      positionsComplete: metadata("status: the report covers every position (an empty complete report is evidence of none)"),
      cashComplete: metadata("status: the report covers every cash balance"),
      payload: sealedColumn("positions (instrumentId, quantity, marketValue, currency)", "cashBalances (currency, balance)", "accountId, source, asOf, positionsComplete, cashComplete (authenticated copies)"),
      createdAt: CREATED
    }
  },
  ReconciliationRun: {
    kind: "private",
    reason: "a derived comparison of the ledger with broker evidence; the newest 20 per user (src/lib/vault/repos/reconciliation-runs.ts)",
    fields: {
      id: ROW_ID,
      userId: OWNER,
      status: metadata("status: matched, mismatched, or stale"),
      asOf: metadata("timestamp: the newest run, and pruning to the newest 20"),
      payload: sealedColumn(
        "tolerance",
        "items (accountId, brokerSnapshotSetId, instrumentId, kind, currency, ledger and broker quantities and amounts, deltas, status)",
        "status, asOf (authenticated copies)"
      ),
      createdAt: CREATED
    }
  },
  UserInstrumentClassification: {
    kind: "private",
    reason: "one user's classification override for one instrument (src/lib/vault/repos/classifications.ts)",
    fields: {
      id: ROW_ID,
      userId: OWNER,
      instrumentIndex: index("instrument: one override per user and instrument (unique per user)"),
      payload: sealedColumn("instrumentId", "assetClass", "vehicle", "sector", "region", "country"),
      updatedAt: metadata("timestamp: the version an editor sends back, so a stale save is refused")
    }
  },
  ValuationSnapshot: {
    kind: "private",
    reason: "one user's derived valuation cache and its build lease (src/lib/vault/repos/valuation-snapshots.ts)",
    fields: {
      userId: metadata("owning user and row id: one snapshot per user"),
      buildId: metadata("build id: the run id routes report, and the binding of every sealed column of the build"),
      engineVersion: metadata("engine version: a build from another engine version is not current"),
      inputsHash: index("valuation-fingerprint of the inputs' SHA-256: tells a current build from a stale one"),
      meta: sealedColumn("baseCurrency", "timeZone", "fromDate", "toDate", "latestPriceDate", "engineVersion (authenticated copy)"),
      buildStartedAt: metadata("timestamp: when the stored build started"),
      builtAt: metadata("timestamp: when the stored build finished"),
      durationMs: metadata("duration"),
      computeMs: metadata("duration"),
      summary: sealedColumn("stats and issues (compressed by the snapshot encoder)"),
      accountDays: sealedColumn("one series per account and day (compressed by the snapshot encoder)"),
      positionDays: sealedColumn("position index and one series per position (each compressed by the snapshot encoder)"),
      pendingBuildId: metadata("the build lease: at most one build per user"),
      buildingSince: metadata("the build lease: an old lease is abandoned"),
      lastFailedAt: metadata("status: a build failed after the stored one")
    }
  },

  // ---------------------------------------------------------------------------------------
  // Shared reference data (no user id)
  // ---------------------------------------------------------------------------------------
  Institution: sharedModel("broker catalogue", ["id", "slug", "name", "country", "createdAt"]),
  Instrument: sharedModel("instrument catalogue (day-granular creation dates)", ["id", "name", "symbol", "isin", "cusip", "figi", "exchange", "currency", "assetType", "createdAt", "updatedAt"]),
  InstrumentAlias: sharedModel("instrument catalogue aliases", ["id", "instrumentId", "source", "aliasType", "aliasValue", "createdAt"]),
  MarketSymbol: sharedModel("provider listings", [
    "id", "provider", "symbol", "quoteCurrency", "providerCurrencyRaw", "currencyInferred", "exchangeName", "exchangeTimezone", "instrumentType", "status",
    "historyFrom", "historyTo", "lastFetchedAt", "lastSuccessAt", "lastFullFetchAt", "consecutiveFailures", "nextAttemptAt", "lastError", "lastChangedAt",
    "createdAt", "updatedAt"
  ]),
  MarketPrice: sharedModel("daily closes", ["marketSymbolId", "date", "close", "fetchId", "fetchedAt"]),
  MarketSplit: sharedModel("provider splits", ["marketSymbolId", "exDate", "numerator", "denominator", "firstSeenAt", "fetchId"]),
  FxRate: sharedModel("ECB reference rates", ["source", "base", "quote", "date", "rate", "fetchId", "fetchedAt"]),
  InstrumentMarketLink: sharedModel("how an instrument is priced; needs rounded to 1 January", [
    "instrumentId", "marketSymbolId", "status", "method", "candidates", "priceCheck", "providerHints", "manualByUserId", "note", "checkedAt", "nextAttemptAt",
    "neededFrom", "createdAt", "updatedAt"
  ]),
  FxCurrencyNeed: sharedModel("currencies some ledger needs, by year", ["currency", "neededFrom"]),
  Benchmark: sharedModel("benchmark catalogue", ["id", "code", "name", "marketSymbolId", "isDefault", "sortOrder", "createdAt"]),
  MarketDataFetch: sharedModel("audit of outbound market-data requests", [
    "id", "provider", "marketSymbolId", "requestKey", "url", "isFullHistory", "httpStatus", "outcome", "startedAt", "durationMs", "responseSha256",
    "responseGzip", "responseBytes", "rowsWritten", "report", "errorMessage"
  ])
};

/** Private models whose repositories are built, and which only `src/lib/vault/` may query. */
export function convertedPrivateModels(): string[] {
  return Object.entries(VAULT_MANIFEST)
    .filter(([, entry]) => entry.kind === "private" && Object.values(entry.fields).some((field) => field.class === "private" && "sealed" in field))
    .map(([model]) => model)
    .sort();
}

/** Private models still stored in plaintext: the gap WP5b closes. */
export function notYetEncryptedModels(): string[] {
  return Object.entries(VAULT_MANIFEST)
    .filter(([, entry]) => entry.kind === "notYetEncrypted")
    .map(([model]) => model)
    .sort();
}

/** Shared reference models: the only tables an instrument's identifiers may appear in. */
export function sharedModels(): string[] {
  return Object.entries(VAULT_MANIFEST)
    .filter(([, entry]) => entry.kind === "shared")
    .map(([model]) => model)
    .sort();
}

