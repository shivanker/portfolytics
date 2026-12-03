import type { Instrument, Prisma, PrismaClient } from "@prisma/client";
import { checkInstrumentIdentity, normalizeInstrumentIdentity } from "@/lib/ledger/identifiers";
import { isCatalogueInstitution } from "@/lib/ledger/institutions";
import type { InstrumentIdentity } from "@/lib/ledger/types";

type DbClient = PrismaClient | Prisma.TransactionClient;

type InstrumentAliasInput = {
  source: string;
  aliasType: string;
  aliasValue: string;
};

/**
 * A broker's own ticker the identity carries that another instrument already holds: the ISIN or
 * contract id decided the instrument, and the ticker was left unattached (`findInstrumentByIdentity`).
 */
export type UnattachedTicker = { source: string; aliasType: string; aliasValue: string; reason: "HELD_BY_ANOTHER_INSTRUMENT" };

type ResolvedInstrumentLookup = {
  status: "RESOLVED";
  instrumentId: string;
  aliasesToAttach: InstrumentAliasInput[];
  /** Present when a broker's ticker was left unattached because another instrument holds it. */
  unattached?: UnattachedTicker[];
};

export type InstrumentLookup =
  /** No instrument has this identity. `aliasesToAttach`: the identity's aliases no other instrument holds, for a new instrument. */
  | { status: "UNRESOLVED"; aliasesToAttach: InstrumentAliasInput[]; unattached?: UnattachedTicker[] }
  | ResolvedInstrumentLookup
  /** `sharedTicker`: the identity named the instrument only by a ticker more than one instrument claims (`SHARED_TICKER_ALIAS_TYPE`). */
  | { status: "AMBIGUOUS"; instrumentIds: string[]; sharedTicker?: string }
  | { status: "CONTRADICTORY"; fields: string[] };

const strongIdentifierFields = ["isin", "cusip", "figi"] as const;
type StrongIdentifierField = (typeof strongIdentifierFields)[number];

/**
 * Alias types that are a broker's own permanent id for one contract, never reused for another
 * security: an Interactive Brokers contract id. Within its broker such an alias is authoritative
 * (WP22): it names its instrument even when the identity's ISIN is new to the catalogue, it
 * contradicts an ISIN or FIGI that names another instrument, and an instrument found only by a
 * symbol that already holds a different one of these is a different security.
 */
const CONTRACT_ID_ALIAS_TYPES: ReadonlySet<string> = new Set(["conid"]);

/**
 * The alias type of a marker that a ticker (a canonical symbol or a catalogue broker's ticker,
 * kept under the same source and value) names more than one instrument: written when resolution
 * leaves the ticker off an instrument because another already holds it
 * (`markSharedTickers`). An identity that names an instrument by that ticker alone, with no ISIN,
 * CUSIP, FIGI, or contract id, is then AMBIGUOUS rather than resolved to the ticker's first
 * holder. No identity carries this type (`aliasProblem` refuses it), so it is never looked up or
 * attached as an alias.
 */
export const SHARED_TICKER_ALIAS_TYPE = "symbol-shared";

function isSymbolAlias(alias: InstrumentAliasInput) {
  return alias.aliasType === "symbol";
}

function isContractIdAlias(alias: InstrumentAliasInput) {
  return alias.source !== "canonical" && CONTRACT_ID_ALIAS_TYPES.has(alias.aliasType);
}

function aliasKey(alias: InstrumentAliasInput) {
  return `${alias.source}\u0000${alias.aliasType}\u0000${alias.aliasValue}`;
}

function normalizeStrongIdentifier(value: string) {
  return value.trim().toUpperCase();
}

function normalizedStrongIdentifier(value: string | undefined) {
  if (!value) return undefined;
  return normalizeStrongIdentifier(value) || undefined;
}

function directStrongAliases(identity: InstrumentIdentity): InstrumentAliasInput[] {
  return strongIdentifierFields.flatMap((field) => {
    const aliasValue = normalizedStrongIdentifier(identity[field]);
    return aliasValue
      ? [{ source: "canonical", aliasType: field, aliasValue }]
      : [];
  });
}

function weakAliases(identity: InstrumentIdentity): InstrumentAliasInput[] {
  return [
    identity.symbol
      ? {
          source: "canonical",
          aliasType: "symbol",
          aliasValue: [identity.symbol, identity.exchange]
            .filter(Boolean)
            .join(":"),
        }
      : null,
    ...(identity.aliases ?? []).filter(
      (alias) =>
        !strongIdentifierFields.includes(
          alias.aliasType.toLowerCase() as StrongIdentifierField,
        ),
    ),
  ].filter(Boolean) as InstrumentAliasInput[];
}

function uniqueAliases(aliases: InstrumentAliasInput[]) {
  return [...new Map(aliases.map((alias) => [aliasKey(alias), alias])).values()];
}

/**
 * The aliases an identity may look up or attach. A broker-scoped alias (its source a broker's
 * slug) is kept only for a catalogue institution: aliases are shared rows, and a broker the user
 * named themselves must not reach one (review finding 2). The canonical aliases stay.
 */
export function instrumentAliases(identity: InstrumentIdentity): InstrumentAliasInput[] {
  return uniqueAliases([...directStrongAliases(identity), ...weakAliases(identity)]).filter(
    (alias) => alias.source === "canonical" || isCatalogueInstitution(alias.source)
  );
}

function strongScalarWhere(strongAliases: InstrumentAliasInput[]): Prisma.InstrumentWhereInput[] {
  return strongAliases.map((alias) => ({
    [alias.aliasType]: alias.aliasValue,
  }));
}

function knownStrongValues(
  instrument: {
    isin: string | null;
    cusip: string | null;
    figi: string | null;
    aliases: Array<{ aliasType: string; aliasValue: string }>;
  },
  field: StrongIdentifierField,
) {
  const values = new Set<string>();
  if (instrument[field]) {
    values.add(normalizeStrongIdentifier(instrument[field]));
  }
  for (const alias of instrument.aliases) {
    if (alias.aliasType.toLowerCase() === field) {
      values.add(normalizeStrongIdentifier(alias.aliasValue));
    }
  }
  return values;
}

/**
 * Finds the catalogue instrument an identity names, without writing. In order:
 *
 * - Two instruments named by the identity's strong identifiers (ISIN, CUSIP, FIGI), or by its
 *   contract ids, are AMBIGUOUS.
 * - A strong identifier and a contract id that name two different instruments are CONTRADICTORY:
 *   the broker's own id says it is another instrument (WP22, review finding 1).
 * - A strong identifier names the instrument. Failing that, a contract id names it (WP22): an ISIN
 *   the catalogue does not know is attached when that instrument has none, and left off when it
 *   has another (an identifier change the broker's contract spans; the catalogue is not changed).
 * - A strong identifier nothing names, with no contract id that names anything, makes a new
 *   instrument, without the aliases other instruments hold.
 * - Without strong identifiers, the weak aliases (symbol, broker ticker) name the instrument, unless
 *   the identity carries a contract id and that instrument already holds a different contract id of
 *   the same broker: then it is another security that reuses the ticker, and a new instrument
 *   (WP22, review finding 2).
 * - Without strong identifiers or contract ids, a ticker of the identity that more than one
 *   instrument claims (a `SHARED_TICKER_ALIAS_TYPE` marker) is AMBIGUOUS with `sharedTicker`: the
 *   ticker alone cannot say which security the row is, and the row needs its ISIN.
 * - Strong identifiers that disagree with what the instrument already holds are CONTRADICTORY,
 *   except on an instrument found by a contract id alone, where they are left off (above).
 * - A catalogue broker's own ticker (a broker-scoped alias that is not a contract id) that belongs
 *   to another instrument than the one found is left unattached and reported (`unattached`) when
 *   that instrument is another security by an identifier: it holds an ISIN, CUSIP, or FIGI that
 *   differs from the identity's, or a contract id of the same broker that differs from the
 *   identity's. The identifier decides the instrument, and one user's file never refuses another's
 *   honest file for a ticker the broker reused or a file paired with another security. When the
 *   holder has no such identifier it may be the same security known so far by its ticker alone,
 *   and the ticker stays CONTRADICTORY (an identifier is attached only through a strong anchor). A
 *   canonical symbol another instrument holds is no conflict (two listings may share a bare
 *   ticker); it is only left unattached, silently. A contract id is covered by the rules above. An
 *   identity that made a new instrument on its first pass finds it again on the next, by the
 *   identifier the new instrument holds.
 *
 * The identity is looked up in its normalised form (`normalizeInstrumentIdentity`), the form
 * `resolveInstrument` stores.
 *
 * `aliasesToAttach` on RESOLVED is every alias of the identity no instrument holds yet, less those
 * left off.
 */
export async function findInstrumentByIdentity(
  prisma: DbClient,
  given: InstrumentIdentity,
): Promise<InstrumentLookup> {
  const identity = normalizeInstrumentIdentity(given);
  const strongAliases = directStrongAliases(identity);
  const strongKeys = new Set(strongAliases.map(aliasKey));
  const aliases = instrumentAliases(identity);
  if (!aliases.length) return { status: "UNRESOLVED", aliasesToAttach: [] };
  const contractAliases = aliases.filter(isContractIdAlias);
  const contractKeys = new Set(contractAliases.map(aliasKey));

  const aliasMatches = await prisma.instrumentAlias.findMany({
    where: {
      OR: aliases.map((alias) => ({
        source: alias.source,
        aliasType: alias.aliasType,
        aliasValue: alias.aliasValue,
      })),
    },
    select: {
      source: true,
      aliasType: true,
      aliasValue: true,
      instrumentId: true,
    },
  });
  const scalarMatches = strongAliases.length
    ? await prisma.instrument.findMany({
        where: { OR: strongScalarWhere(strongAliases) },
        select: { id: true },
      })
    : [];
  const strongMatchedIds = new Set([
    ...aliasMatches
      .filter((match) => strongKeys.has(aliasKey(match)))
      .map((match) => match.instrumentId),
    ...scalarMatches.map((match) => match.id),
  ]);
  const contractMatchedIds = new Set(
    aliasMatches.filter((match) => contractKeys.has(aliasKey(match))).map((match) => match.instrumentId),
  );
  const weakMatchedIds = new Set(
    aliasMatches
      .filter((match) => !strongKeys.has(aliasKey(match)))
      .map((match) => match.instrumentId),
  );

  if (strongMatchedIds.size > 1) {
    return { status: "AMBIGUOUS", instrumentIds: [...strongMatchedIds] };
  }
  if (contractMatchedIds.size > 1) {
    return { status: "AMBIGUOUS", instrumentIds: [...contractMatchedIds] };
  }
  const strongMatch = [...strongMatchedIds][0];
  const contractMatch = [...contractMatchedIds][0];
  if (strongMatch && contractMatch && strongMatch !== contractMatch) {
    return { status: "CONTRADICTORY", fields: [...new Set(contractAliases.map((alias) => alias.aliasType))] };
  }

  const owned = new Set(aliasMatches.map(aliasKey));
  const unowned = () => aliases.filter((alias) => !owned.has(aliasKey(alias)));

  let instrumentId: string | undefined;
  /** Found by a contract id alone: strong identifiers it already holds otherwise are left off, not a contradiction. */
  let byContractOnly = false;
  if (strongAliases.length) {
    instrumentId = strongMatch ?? contractMatch;
    byContractOnly = !strongMatch && Boolean(contractMatch);
    if (!instrumentId) {
      // A strong identifier the catalogue does not know. A symbol held by another instrument is
      // no reason to refuse it: two instruments may share a ticker (two exchanges, or a broker that
      // reused its ticker), and one user's file must not decide what another user can import. The
      // new instrument is created without the aliases another instrument holds, so the ticker stays
      // on one row; a broker's ticker left off is reported, and every ticker left off is marked as
      // shared (`markSharedTickers`), so a symbol-only file is then refused, not resolved to its first holder.
      const tickers = await brokerTickersHeldElsewhere(prisma, aliasMatches, { strongAliases, strongKeys, contractAliases, contractKeys }, undefined);
      if (tickers.contradictory.length) return { status: "CONTRADICTORY", fields: tickers.contradictory };
      const { unattached } = tickers;
      return { status: "UNRESOLVED", aliasesToAttach: unowned(), ...(unattached.length ? { unattached } : {}) };
    }
  } else if (contractMatch) {
    instrumentId = contractMatch;
  } else {
    if (!contractAliases.length) {
      const symbolAliases = aliases.filter(isSymbolAlias);
      const shared = symbolAliases.length
        ? await prisma.instrumentAlias.findMany({
            where: {
              aliasType: SHARED_TICKER_ALIAS_TYPE,
              OR: symbolAliases.map((alias) => ({ source: alias.source, aliasValue: alias.aliasValue })),
            },
            select: { aliasValue: true, instrumentId: true },
            orderBy: [{ source: "asc" }, { aliasValue: "asc" }],
          })
        : [];
      if (shared.length) {
        return {
          status: "AMBIGUOUS",
          instrumentIds: [...new Set([...weakMatchedIds, ...shared.map((marker) => marker.instrumentId)])],
          sharedTicker: shared[0].aliasValue.split(":")[0],
        };
      }
    }
    if (weakMatchedIds.size > 1) {
      return { status: "AMBIGUOUS", instrumentIds: [...weakMatchedIds] };
    }
    instrumentId = [...weakMatchedIds][0];
    if (!instrumentId) return { status: "UNRESOLVED", aliasesToAttach: unowned() };
    if (contractAliases.length) {
      // None of the identity's contract ids belongs to any instrument (else `contractMatch`), so a
      // contract id of the same broker on the instrument the symbol found is a different contract.
      const otherContract = await prisma.instrumentAlias.findFirst({
        where: {
          instrumentId,
          OR: [...new Map(contractAliases.map((alias) => [`${alias.source}\u0000${alias.aliasType}`, alias])).values()].map(
            (alias) => ({ source: alias.source, aliasType: alias.aliasType }),
          ),
        },
        select: { id: true },
      });
      if (otherContract) return { status: "UNRESOLVED", aliasesToAttach: unowned() };
    }
  }

  // A catalogue broker's ticker another instrument holds: when that instrument is another
  // security by an identifier, the identifier that found this one decides, and the ticker is left
  // off and reported; otherwise it stays a conflict to review.
  const tickers = await brokerTickersHeldElsewhere(prisma, aliasMatches, { strongAliases, strongKeys, contractAliases, contractKeys }, instrumentId);
  if (tickers.contradictory.length) return { status: "CONTRADICTORY", fields: tickers.contradictory };
  const { unattached } = tickers;

  const instrument = await prisma.instrument.findUniqueOrThrow({
    where: { id: instrumentId },
    select: {
      isin: true,
      cusip: true,
      figi: true,
      aliases: {
        where: {
          source: "canonical",
          aliasType: { in: [...strongIdentifierFields] },
        },
        select: { aliasType: true, aliasValue: true },
      },
    },
  });
  const aliasOwner = new Map(
    aliasMatches.map((match) => [aliasKey(match), match.instrumentId]),
  );
  const disagreeing = strongAliases.filter((alias) => {
    const field = alias.aliasType as StrongIdentifierField;
    const owner = aliasOwner.get(aliasKey(alias));
    if (owner === instrumentId) return false;
    const known = knownStrongValues(instrument, field);
    return known.size > 0 && !known.has(normalizeStrongIdentifier(alias.aliasValue));
  });
  if (disagreeing.length && !byContractOnly) {
    return { status: "CONTRADICTORY", fields: disagreeing.map((alias) => alias.aliasType) };
  }
  const leftOff = new Set(disagreeing.map(aliasKey));

  const aliasesToAttach = aliases.filter((alias) => !aliasOwner.has(aliasKey(alias)) && !leftOff.has(aliasKey(alias)));
  return { status: "RESOLVED", instrumentId, aliasesToAttach, ...(unattached.length ? { unattached } : {}) };
}

/**
 * The identity's broker tickers (broker-scoped aliases that are neither strong identifiers nor
 * contract ids) that an instrument other than `instrumentId` holds. A ticker whose holder is
 * another security by an identifier (it holds an ISIN, CUSIP, or FIGI that differs from the
 * identity's, or a contract id of the same broker that differs from the identity's) is
 * `unattached`: the broker reused it, or the file pairs it with another security, and the
 * identifier decides. A holder with nothing to tell the two apart may be the same security known
 * so far by its ticker alone: that stays `contradictory` (a conflict to review), since an
 * identifier is attached to an instrument only through a strong anchor.
 */
async function brokerTickersHeldElsewhere(
  prisma: DbClient,
  aliasMatches: Array<InstrumentAliasInput & { instrumentId: string }>,
  identity: { strongAliases: InstrumentAliasInput[]; strongKeys: Set<string>; contractAliases: InstrumentAliasInput[]; contractKeys: Set<string> },
  instrumentId: string | undefined,
): Promise<{ unattached: UnattachedTicker[]; contradictory: string[] }> {
  const held = aliasMatches.filter((match) => {
    const key = aliasKey(match);
    return match.source !== "canonical" && !identity.strongKeys.has(key) && !identity.contractKeys.has(key) && match.instrumentId !== instrumentId;
  });
  if (!held.length) return { unattached: [], contradictory: [] };
  const contractTypes = [...new Map(identity.contractAliases.map((alias) => [`${alias.source}\u0000${alias.aliasType}`, alias])).values()];
  const holders = await prisma.instrument.findMany({
    where: { id: { in: [...new Set(held.map((match) => match.instrumentId))] } },
    select: {
      id: true,
      isin: true,
      cusip: true,
      figi: true,
      aliases: {
        where: {
          OR: [
            { source: "canonical", aliasType: { in: [...strongIdentifierFields] } },
            ...contractTypes.map((alias) => ({ source: alias.source, aliasType: alias.aliasType })),
          ],
        },
        select: { source: true, aliasType: true, aliasValue: true },
      },
    },
  });
  const anotherSecurity = new Set(
    holders
      .filter((holder) => {
        const strong = { ...holder, aliases: holder.aliases.filter((alias) => alias.source === "canonical") };
        const differentStrong = identity.strongAliases.some((alias) => {
          const known = knownStrongValues(strong, alias.aliasType as StrongIdentifierField);
          return known.size > 0 && !known.has(normalizeStrongIdentifier(alias.aliasValue));
        });
        const differentContract = identity.contractAliases.some((alias) =>
          holder.aliases.some((own) => own.source === alias.source && own.aliasType === alias.aliasType && own.aliasValue !== alias.aliasValue),
        );
        return differentStrong || differentContract;
      })
      .map((holder) => holder.id),
  );
  const unattached = new Map<string, UnattachedTicker>();
  const contradictory = new Set<string>();
  for (const match of held) {
    if (anotherSecurity.has(match.instrumentId)) {
      unattached.set(aliasKey(match), { source: match.source, aliasType: match.aliasType, aliasValue: match.aliasValue, reason: "HELD_BY_ANOTHER_INSTRUMENT" });
    } else {
      contradictory.add(match.aliasType);
    }
  }
  return { unattached: [...unattached.values()], contradictory: [...contradictory] };
}

function ambiguousInstrumentError(sharedTicker?: string) {
  return Object.assign(
    new Error(
      sharedTicker
        ? `The ticker ${sharedTicker} names more than one instrument in the catalogue, so a row naming it without an ISIN cannot say which; the row needs its ISIN.`
        : "Instrument aliases resolve to multiple instruments",
    ),
    { status: 409 },
  );
}

/**
 * Records that each ticker of the identity (a canonical symbol or a catalogue broker's ticker)
 * which an instrument other than `instrumentId` holds names more than one instrument: one
 * `SHARED_TICKER_ALIAS_TYPE` marker per source and value, on the instrument the ticker was left
 * off. Later identities that name an instrument by that ticker alone are AMBIGUOUS
 * (`findInstrumentByIdentity`) instead of silently taking the ticker's first holder.
 */
async function markSharedTickers(prisma: Prisma.TransactionClient, instrumentId: string, identity: InstrumentIdentity) {
  const symbols = instrumentAliases(identity).filter(isSymbolAlias);
  if (!symbols.length) return;
  const heldElsewhere = await prisma.instrumentAlias.findMany({
    where: {
      instrumentId: { not: instrumentId },
      OR: symbols.map((alias) => ({ source: alias.source, aliasType: alias.aliasType, aliasValue: alias.aliasValue })),
    },
    select: { source: true, aliasValue: true },
  });
  if (!heldElsewhere.length) return;
  await prisma.instrumentAlias.createMany({
    data: heldElsewhere.map((alias) => ({ instrumentId, source: alias.source, aliasType: SHARED_TICKER_ALIAS_TYPE, aliasValue: alias.aliasValue })),
    skipDuplicates: true,
  });
}

function contradictoryInstrumentError(fields: string[]) {
  return Object.assign(
    new Error(`Instrument identifiers conflict: ${fields.join(", ")}`),
    { status: 409 },
  );
}

async function attachAliases(
  prisma: Prisma.TransactionClient,
  instrumentId: string,
  aliases: InstrumentAliasInput[],
) {
  if (!aliases.length) return [];
  return prisma.instrumentAlias.createManyAndReturn({
    data: aliases.map((alias) => ({ ...alias, instrumentId })),
    skipDuplicates: true,
  });
}

function retryInstrumentResolution() {
  return Object.assign(
    new Error("Instrument aliases changed during import commit"),
    { retryableLedgerTransaction: true },
  );
}

export function isRetryableInstrumentResolutionError(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    "retryableLedgerTransaction" in error &&
    error.retryableLedgerTransaction === true
  );
}

/**
 * The last check before anything reaches the shared catalogue: every field of the identity that
 * can be written there, and every alias, must be of its shape (`checkInstrumentIdentity`; formats
 * already hold such rows out; this covers every other caller, and corrections and profiles).
 */
function assertCatalogueIdentity(identity: InstrumentIdentity): InstrumentIdentity {
  const checked = checkInstrumentIdentity(identity);
  if (!checked.ok) throw Object.assign(new Error(`${checked.reason}, so it is not added to the instrument catalogue.`), { status: 400 });
  return checked.identity;
}

/** The strong identifiers market-data resolution searches by (`figiJobFor`, `isinSearchFor`). */
const MARKET_IDENTIFIER_FIELDS = ["isin", "figi"] as const;

/**
 * The market identifier kinds (ISIN, FIGI) among `attached` that the instrument had no value of
 * before, neither as a column nor as a canonical alias. Read before the aliases are attached.
 */
async function newMarketIdentifiers(prisma: Prisma.TransactionClient, instrumentId: string, attached: InstrumentAliasInput[]) {
  const kinds = MARKET_IDENTIFIER_FIELDS.filter((field) => attached.some((alias) => alias.source === "canonical" && alias.aliasType === field));
  if (!kinds.length) return [];
  const instrument = await prisma.instrument.findUniqueOrThrow({
    where: { id: instrumentId },
    select: {
      isin: true,
      cusip: true,
      figi: true,
      aliases: { where: { source: "canonical", aliasType: { in: [...strongIdentifierFields] } }, select: { aliasType: true, aliasValue: true } },
    },
  });
  return kinds.filter((field) => knownStrongValues(instrument, field).size === 0);
}

/**
 * Makes the instrument's market link due for resolution (`linkIsDue`) once its identifiers have
 * improved: a link resolved before the catalogue knew an ISIN or FIGI was found without it, and a
 * RESOLVED link is otherwise never looked at again. The retry day becomes the day the link was
 * last checked, which is already past for any later run and tells no one anything new; a MANUAL
 * or NO_MARKET_DATA decision is left alone. The link's revision is incremented, so a resolution
 * whose facts were read before the identifier does not publish over it.
 *
 * Locks are taken in the order every market link writer uses: the instrument's row first (written
 * without change), then the link. A resolution publishing for the instrument meanwhile writes the
 * instrument's row too, so this serializable transaction either waits for it and then fails and
 * is retried (seeing its link), or makes that resolution, which rereads the identifiers after the
 * lock, step back (`resolveInstrumentLinks`).
 */
async function markMarketLinkDue(prisma: Prisma.TransactionClient, instrumentId: string) {
  // Through the client, not raw SQL: a serialization failure then surfaces as the error the
  // import's retry recognises (P2034).
  const { name } = await prisma.instrument.findUniqueOrThrow({ where: { id: instrumentId }, select: { name: true } });
  await prisma.instrument.update({ where: { id: instrumentId }, data: { name } });
  await prisma.$executeRaw`
    UPDATE "InstrumentMarketLink" SET "nextAttemptAt" = "checkedAt", "revision" = "revision" + 1
    WHERE "instrumentId" = ${instrumentId}
      AND "status" NOT IN ('MANUAL', 'NO_MARKET_DATA')`;
}

function unfindableInstrumentError() {
  return Object.assign(
    new Error(
      "The instrument names no identifier the catalogue could find it by again (a symbol, an ISIN, CUSIP, or FIGI, or a broker's alias), so it is not added to the instrument catalogue.",
    ),
    { status: 400 },
  );
}

/** How many shared-ticker markers the catalogue holds; a commit compares it before and after its resolutions. */
export async function countSharedTickerMarkers(prisma: Prisma.TransactionClient): Promise<number> {
  return prisma.instrumentAlias.count({ where: { aliasType: SHARED_TICKER_ALIAS_TYPE } });
}

/**
 * Refuses an identity that the catalogue, as it is now, cannot tell apart. For a commit that
 * resolved an identity naming only a ticker and then, from a later row, learned that the ticker
 * is shared (a marker written inside the same transaction): the earlier resolution was made
 * before the marker and a remembered one never looks again.
 */
export async function assertIdentityStillResolves(prisma: Prisma.TransactionClient, given: InstrumentIdentity): Promise<void> {
  const found = await findInstrumentByIdentity(prisma, assertCatalogueIdentity(given));
  if (found.status === "AMBIGUOUS") throw ambiguousInstrumentError(found.sharedTicker);
}

export async function resolveInstrument(
  prisma: Prisma.TransactionClient,
  given: InstrumentIdentity | undefined,
): Promise<Instrument | null> {
  return (await resolveInstrumentWithNotes(prisma, given)).instrument;
}

/**
 * `resolveInstrument`, with what the catalogue left off that the caller may want to show: each
 * broker ticker the identity carries that another instrument holds (`UnattachedTicker`). The
 * instrument is still resolved by its ISIN or contract id; the ticker is only not attached. For a
 * preview or loader that has a channel for notes; `resolveInstrument` drops them.
 */
export async function resolveInstrumentWithNotes(
  prisma: Prisma.TransactionClient,
  given: InstrumentIdentity | undefined,
): Promise<{ instrument: Instrument | null; unattached: UnattachedTicker[] }> {
  if (!given) return { instrument: null, unattached: [] };
  // Everything below uses the identity that passed the check, in the form it was checked in.
  const identity = assertCatalogueIdentity(given);

  const initial = await findInstrumentByIdentity(prisma, identity);
  if (initial.status === "AMBIGUOUS") throw ambiguousInstrumentError(initial.sharedTicker);
  if (initial.status === "CONTRADICTORY") {
    throw contradictoryInstrumentError(initial.fields);
  }
  if (initial.status === "RESOLVED") {
    const improved = await newMarketIdentifiers(prisma, initial.instrumentId, initial.aliasesToAttach);
    const inserted = await attachAliases(
      prisma,
      initial.instrumentId,
      initial.aliasesToAttach,
    );
    if (inserted.length !== initial.aliasesToAttach.length) {
      throw retryInstrumentResolution();
    }
    if (improved.length) await markMarketLinkDue(prisma, initial.instrumentId);
    await markSharedTickers(prisma, initial.instrumentId, identity);
    const instrument = await prisma.instrument.findUniqueOrThrow({
      where: { id: initial.instrumentId },
    });
    return { instrument, unattached: initial.unattached ?? [] };
  }

  // An instrument is only ever found again by a strong identifier column or an alias; without one,
  // every later lookup would miss it and create it again (review finding 3).
  const fresh = initial.aliasesToAttach;
  const strongColumns = [identity.isin, identity.cusip, identity.figi].some((value) => normalizedStrongIdentifier(value));
  if (!strongColumns && !fresh.length) throw unfindableInstrumentError();

  const candidate = await prisma.instrument.create({
    data: {
      name:
        identity.name ??
        identity.symbol ??
        identity.isin ??
        "Unknown instrument",
      symbol: identity.symbol,
      isin: normalizedStrongIdentifier(identity.isin),
      cusip: normalizedStrongIdentifier(identity.cusip),
      figi: normalizedStrongIdentifier(identity.figi),
      exchange: identity.exchange,
      currency: identity.currency,
      assetType: identity.assetType,
    },
  });
  await markSharedTickers(prisma, candidate.id, identity);
  if (!fresh.length) return { instrument: candidate, unattached: initial.unattached ?? [] };

  const inserted = await attachAliases(prisma, candidate.id, fresh);
  if (inserted.length !== fresh.length) {
    throw retryInstrumentResolution();
  }
  return { instrument: candidate, unattached: initial.unattached ?? [] };
}
