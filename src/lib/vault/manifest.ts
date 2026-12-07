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
 *
 * A new field is private unless there is a recorded reason for it not to be.
 */

export type FieldClass = "shared" | "metadata" | "index" | "private";

/**
 * Where a free-text or JSON field of a shared model gets its value (review guardrail gap: a
 * shared row must not hold anything derived from one user's private data). The manifest test
 * requires one for every `String` and `Json` field of a shared model, and refuses `user`.
 *
 * - `provider`: what a market-data provider returned (a listing's currency, a close, an error).
 * - `operator`: the seeded catalogue, or what an admin set (a note, a benchmark).
 * - `statement`: an instrument's public name and identifiers as an uploaded statement gave
 *   them: reference data about the security, not the user's holding (that a row appears at all
 *   is the "catalogue timing" leak the privacy model records). Formats hold out a row whose
 *   symbol, ISIN, or name is not of its shape (`src/lib/ledger/identifiers.ts`), the catalogue
 *   refuses one, and a name is replaced by the identifier provider's once resolution has one.
 * - `system`: made by the application from shared data only (ids, method names, fixed text,
 *   request keys built from tickers, identifiers, and shared needs).
 * - `need`: a shared need rounded to a year (the "history depth" leak the privacy model records).
 * - `user`: derived from one user's private data. Never allowed on a shared model.
 */
export type SharedSource = "provider" | "operator" | "statement" | "system" | "need" | "user";

export type FieldEntry =
  | { readonly class: "shared"; readonly source?: SharedSource }
  | { readonly class: "metadata"; readonly reason: string }
  | { readonly class: "index"; readonly reason: string }
  | { readonly class: "private"; readonly sealed?: readonly string[]; readonly reason?: string };

/** How a model is held: shared reference data, or a private model (metadata, indexes, and sealed columns). */
export type ModelKind = "shared" | "private";

export interface ModelEntry {
  readonly kind: ModelKind;
  readonly reason?: string;
  readonly fields: Readonly<Record<string, FieldEntry>>;
}

const shared = { class: "shared" } as const;
const metadata = (reason: string) => ({ class: "metadata", reason }) as const;
const index = (reason: string) => ({ class: "index", reason }) as const;
const sealedColumn = (...sealed: string[]) => ({ class: "private", sealed }) as const;

const ROW_ID = metadata("row id: joins and the additional authenticated data");
const OWNER = metadata("owning user: scopes every query");
const CREATED = metadata("timestamp: ordering and the valuation fingerprint");
const UPDATED = metadata("timestamp: the valuation fingerprint");

/**
 * A shared model: every field is shared. `fields` names each field's source (`SharedSource`), or
 * null for a field that holds no text (a number, a date, a flag, an enum, bytes).
 */
function sharedModel(reason: string, fields: Record<string, SharedSource | null>): ModelEntry {
  return {
    kind: "shared",
    reason,
    fields: Object.fromEntries(Object.entries(fields).map(([field, source]) => [field, source === null ? shared : { class: "shared", source }]))
  };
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
      debugTag: index("debug-window tag over the user id and the window's end: a window the user's key did not make is not honoured"),
      signInFailures: metadata("sign-in throttling"),
      signInBlockedUntil: metadata("sign-in throttling"),
      knownDeviceSignInFailures: metadata("sign-in throttling"),
      knownDeviceBlockedUntil: metadata("sign-in throttling"),
      docMigratedAt: metadata("the per-user marker of the move: writes are refused while it is set (src/lib/security/move-lock.ts)")
    }
  },
  Session: {
    kind: "private",
    reason: "one signed-in session: a wrapped key that opens nothing without the session cookie's key (src/lib/security/session-store.ts)",
    fields: {
      id: metadata("session id: the cookie names its row"),
      userId: OWNER,
      wrappedDataKey: { class: "private", reason: "the data key wrapped under the session key, which only the session cookie holds" },
      createdAt: CREATED,
      expiresAt: metadata("expiry: an expired row is refused, and swept at sign-in and by the daily cron")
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
  // A user's rows: sealed behind the vault repositories (src/lib/vault/repos/)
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
      payload: sealedColumn("filename", "statement summary (format, parse options, accounts, held-out rows, self-check, staged evidence)", "source (authenticated copy)", "rawPayloadId (authenticated copy)"),
      rowCount: metadata("count"),
      insertedCount: metadata("count"),
      skippedCount: metadata("count"),
      duplicateCount: metadata("count"),
      conflictCount: metadata("count"),
      errorCount: metadata("count"),
      heldOutCount: metadata("count"),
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
        "instrumentId", "currency", "quantity", "price", "priceCurrency (only when not currency)", "amount", "fees", "taxes", "fxRate", "settleDate", "externalId", "description", "metadata",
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
      statedOffset: sealedColumn("offsetMinutes: the UTC offset the evidence stated its as-of time in (null before it was kept)"),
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
  UserListingChoice: {
    kind: "private",
    reason: "one user's choice of how one instrument is priced (src/lib/vault/repos/listing-choices.ts)",
    fields: {
      id: ROW_ID,
      userId: OWNER,
      instrumentIndex: index("instrument: one choice per user and instrument (unique per user)"),
      revision: metadata("the version an editor sends back, so a stale save is refused"),
      payload: sealedColumn("instrumentId", "choice", "origin", "checkAtChoice", "chosenAt"),
      createdAt: metadata("timestamp"),
      updatedAt: metadata("timestamp")
    }
  },
  TransferDecision: {
    kind: "private",
    reason: "one user's decision that a withdrawal and a deposit are, or are not, one movement between their own accounts (src/lib/vault/repos/transfer-decisions.ts)",
    fields: {
      id: ROW_ID,
      userId: OWNER,
      kind: metadata("link or dismissal: the check constraint ties each kind to its indexes"),
      outEndIndex: index("transfer-end of the withdrawal's name (a link only): checked on read against the payload; unique per user"),
      inEndIndex: index("transfer-end of the deposit's name (a link only): checked on read against the payload; unique per user"),
      pairIndex: index("transfer-pair of the two names (a dismissal only): one dismissal per pair (unique per user)"),
      payload: sealedColumn("out and in: each row's account id and dedupe key, with its trade date, currency, and amount when recorded", "kind (authenticated copy)"),
      createdAt: CREATED
    }
  },
  TransferLinkEnd: {
    kind: "private",
    reason:
      "one end of one user's recorded link, so the database refuses a row as an end of two links in either role (src/lib/vault/repos/transfer-decisions.ts); blind index and ids only, the same index the link row carries",
    fields: {
      userId: OWNER,
      endIndex: index("transfer-end of the row's name: a row is an end of at most one link, as withdrawal or deposit (primary key with the user)"),
      decisionId: metadata("link to the user's own link, deleted with it")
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
      meta: sealedColumn("baseCurrency", "timeZone", "fromDate", "toDate", "latestPriceDate", "engineVersion, inputsHash (authenticated copies)"),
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
  Institution: sharedModel("broker catalogue (seeded only; an import never creates a row)", {
    id: "system", slug: "operator", name: "operator", country: "operator", createdAt: null
  }),
  Instrument: sharedModel("instrument catalogue (day-granular creation dates, no update time)", {
    id: "system", name: "statement", symbol: "statement", isin: "statement", cusip: "statement", figi: "statement", exchange: "statement",
    currency: "statement", assetType: "statement", createdAt: null
  }),
  InstrumentAlias: sharedModel("instrument catalogue aliases (canonical, or scoped to a catalogue broker)", {
    id: "system", instrumentId: "system", source: "system", aliasType: "system", aliasValue: "statement", createdAt: null
  }),
  MarketSymbol: sharedModel("provider listings", {
    // The currency the provider states, or for a listing whose provider states none, the one an
    // admin stated when linking it (no provider text); never a user's trade currency. An earlier
    // build's trade-inferred currency (`currencyInferred` true) is cleared (`clearTradeInferredCurrency`).
    id: "system", provider: "system", symbol: "provider", quoteCurrency: "provider", providerCurrencyRaw: "provider", currencyInferred: null,
    exchangeName: "provider", exchangeTimezone: "provider", instrumentType: "provider", status: null, historyFrom: null, historyTo: null,
    lastFetchedAt: null, lastSuccessAt: null, lastFullFetchAt: null, lastTopUpAt: null, consecutiveFailures: null, nextAttemptAt: null, lastError: "provider",
    lastChangedAt: null, createdAt: null, updatedAt: null
  }),
  MarketPrice: sharedModel("daily closes", { marketSymbolId: "system", date: null, close: null, fetchId: "system", fetchedAt: null }),
  MarketSplit: sharedModel("provider splits", {
    marketSymbolId: "system", exDate: null, numerator: null, denominator: null, firstSeenAt: null, fetchId: "system"
  }),
  // WP31: live prices. The newest quote per listing and the newest rate per currency against the
  // euro, both overwritten by a newer answer; never a close or a daily rate.
  MarketQuote: sharedModel("the newest intraday quote per listing", {
    marketSymbolId: "system", price: null, currencyRaw: "provider", quotedAt: null, sessionDate: null, sessionEnd: null,
    delayed: null, fetchedAt: null, fetchId: "system"
  }),
  LiveFxRate: sharedModel("the newest intraday rate per currency against the euro", {
    quote: "system", rate: null, quotedAt: null, sessionEnd: null, fetchedAt: null, fetchId: "system"
  }),
  FxRate: sharedModel("ECB reference rates", { source: "system", base: "system", quote: "provider", date: null, rate: null, fetchId: "system", fetchedAt: null }),
  InstrumentMarketLink: sharedModel("how an instrument is priced: outcome only (no cross-check figures), needs rounded to 1 January, day-granular times", {
    instrumentId: "system", marketSymbolId: "system", status: null, method: "system",
    // Fixed text or what the provider said (resolution.ts `sharedCandidateRecord`).
    candidates: "system",
    priceCheckPassed: null, providerHints: "provider", manualByUserId: "operator", note: "operator", checkedAt: null, nextAttemptAt: null,
    neededFrom: null, createdAt: null,
    // A counter every decision write increments (resolution.ts publishes over the one it read).
    revision: null
  }),
  InstrumentMarketNeed: sharedModel("instruments some ledger needs prices for, by year, recorded at import before any link exists", {
    instrumentId: "system", neededFrom: null
  }),
  // Says that some user chose or confirmed a listing, and the year its need starts (the "chosen
  // listing" leak the privacy model records); never which user or which instrument.
  ListingNeed: sharedModel("listings some user's own choice needs prices for, by year", { marketSymbolId: "system", neededFrom: null }),
  // WP29: built from the instrument's shared catalogue facts only; what the model answered,
  // shape-checked (src/lib/market-data/suggestions.ts).
  ListingSuggestion: sharedModel("the newest model answer for an instrument's catalogue facts", {
    instrumentId: "system", requestDigest: "system", askedOn: null, model: "system", outcome: "system", suggestions: "provider", fetchId: "system"
  }),
  FxCurrencyNeed: sharedModel("currencies some ledger needs, by year", { currency: "need", neededFrom: null }),
  Benchmark: sharedModel("benchmark catalogue", {
    id: "operator", code: "operator", name: "operator", marketSymbolId: "operator", isDefault: null, sortOrder: null, createdAt: null
  }),
  MarketDataFetch: sharedModel("audit of outbound market-data requests", {
    id: "system", provider: "system", marketSymbolId: "system", requestKey: "system", url: "system", isFullHistory: null, httpStatus: null,
    outcome: null, startedAt: null, durationMs: null, responseSha256: "provider", responseGzip: null, responseBytes: null, rowsWritten: null,
    report: "system", errorMessage: "provider"
  })
};

/** Private models whose repositories are built, and which only `src/lib/vault/` may query. */
/**
 * Private models that hold only blind indexes and ids of a user's rows, with no sealed column:
 * the database enforces a rule on them that it cannot read from the sealed rows. Repository-only
 * like the converted models.
 */
export function indexOnlyPrivateModels(): string[] {
  return Object.entries(VAULT_MANIFEST)
    .filter(([, entry]) => entry.kind === "private" && Object.values(entry.fields).some((field) => field.class === "index") && Object.values(entry.fields).every((field) => field.class === "index" || field.class === "metadata"))
    .map(([model]) => model)
    .sort();
}

export function convertedPrivateModels(): string[] {
  return Object.entries(VAULT_MANIFEST)
    .filter(([, entry]) => entry.kind === "private" && Object.values(entry.fields).some((field) => field.class === "private" && "sealed" in field))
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

