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
  /**
   * The instrument was chosen by the user's own ledger (`"own"`), by age among several lines
   * (`"age"`), or as the security's one line (`"default"`), not by anything the catalogue or the
   * file says about that instrument: `aliasesToAttach` is empty, so such a choice never becomes a
   * shared alias. A choice by the user's own ledger or by age writes nothing at all (a guess
   * between lines must not become a claim other users' lookups read); the one line of a security
   * still records that a ticker of the identity which another instrument holds names two
   * instruments (it is the same for every user).
   */
  tentative?: "own" | "age" | "default";
  /** The instrument states no currency and the identity says what its line trades in: `resolveInstrument` records it. */
  fillCurrency?: string;
  /**
   * Present when the identity names a shared ticker alone and the user's own ledger settled it:
   * the ticker, and every instrument it could have meant (the one chosen among them).
   */
  settledShared?: { ticker: string; claimantIds: string[] };
  /** On a tentative result: the identity's tickers (alias keys) that the chosen instrument does not hold. */
  unheldTickers?: string[];
};

export type InstrumentLookup =
  /** No instrument has this identity. `aliasesToAttach`: the identity's aliases no other instrument holds, for a new instrument. */
  | { status: "UNRESOLVED"; aliasesToAttach: InstrumentAliasInput[]; unattached?: UnattachedTicker[] }
  | ResolvedInstrumentLookup
  /** `sharedTicker`: the identity named the instrument only by a ticker more than one instrument claims (`SHARED_TICKER_ALIAS_TYPE`). */
  | {
      status: "AMBIGUOUS";
      instrumentIds: string[];
      sharedTicker?: string;
      /** With `sharedTicker`: the instruments every ticker of the identity names (a subset of `instrumentIds`, empty when its tickers name no instrument in common). */
      compatibleIds?: string[];
    }
  | { status: "CONTRADICTORY"; fields: string[] };

/**
 * Which of the given catalogue instruments the importing user's own ledger already has rows on
 * (`ownInstruments` in `own-instruments.ts`). It only ever breaks a tie the catalogue cannot: a
 * ticker more than one instrument claims, or several lines of one ISIN in one currency. A user
 * whose ledger holds one of them keeps resolving to it, whatever other users import later.
 */
export type OwnInstruments = (instrumentIds: string[]) => Promise<ReadonlySet<string>>;

export type InstrumentLookupOptions = {
  own?: OwnInstruments;
  /**
   * The currency the row establishes that the instrument's line trades in: a trade's price
   * currency. Left undefined, the identity's own `currency` is taken as that (a statement's
   * instrument list, a fund's profile, a position). `null` says the row establishes none: an
   * income, tax, or transfer row's currency is what was paid, not what the line is quoted in.
   */
  lineCurrency?: string | null;
  /**
   * Filled by `resolveInstrument` when it stores a row on an instrument without attaching the
   * identity's tickers (a tentative choice): each such ticker (its alias key) and the instrument.
   * A commit's last check refuses a row that names one of those tickers alone and went elsewhere
   * (`assertIdentityStillResolves`).
   */
  tentativeTickers?: Map<string, string>;
  /**
   * The lines this commit's own trades name (resolved before any other row). With the lines the
   * user's ledger already holds (`own`) they are the lines a row that states no line is taken to
   * be of, so a dividend that comes before its line's first trade in one file finds that line.
   */
  commitLines?: ReadonlySet<string>;
  /** `false`: the caller may not add an instrument to the catalogue; an identity nothing names is refused. */
  create?: false;
};

const strongIdentifierFields = ["isin", "cusip", "figi"] as const;
type StrongIdentifierField = (typeof strongIdentifierFields)[number];

/**
 * Alias types that are a broker's own permanent id for one contract, never reused for another
 * security: an Interactive Brokers contract id. Within its broker such an alias is authoritative
 * (WP22): it names its instrument even when the identity's ISIN is new to the catalogue, it
 * contradicts an ISIN or FIGI that names another instrument, and an instrument found only by a
 * symbol that already holds a different one of these is a different security.
 */
export const CONTRACT_ID_ALIAS_TYPES: ReadonlySet<string> = new Set(["conid"]);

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
/**
 * A marker's value is the ticker, this separator, and the id of the instrument it marks: aliases
 * are unique by source, type, and value, and a ticker may be left off any number of instruments,
 * each of which must be remembered as a claimant. No ticker or exchange code contains it. A
 * marker written before this carries the ticker alone and is read the same.
 */
const SHARED_TICKER_SEPARATOR = "|";

function sharedTickerOf(markerValue: string): string {
  return markerValue.split(SHARED_TICKER_SEPARATOR)[0];
}


/** Currency codes that are a minor unit of another: a line quoted in pence trades in pounds. */
const LINE_CURRENCY_MAJOR: Readonly<Record<string, string>> = { GBX: "GBP", ZAC: "ZAR", ILA: "ILS" };

/** The currency a trading line is compared by: upper-cased, a minor unit as its major currency; undefined when not stated. */
export function lineCurrency(currency: string | null | undefined): string | undefined {
  const code = currency?.trim().toUpperCase();
  if (!code) return undefined;
  return LINE_CURRENCY_MAJOR[code] ?? code;
}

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
 * - An instrument is one trading line of a security: the ISIN names the security, and a security
 *   may trade on several lines (one fund quoted in dollars and in pounds, each with its own
 *   ticker, price, and position at the broker). Instruments that all hold the identity's ISIN are
 *   its lines, and the identity is one of them or a new one: the line holding one of its contract
 *   ids; failing that the line `pickLine` chooses (never a line holding another contract id of the
 *   same broker; then the listing's FIGI or CUSIP or the broker's own ticker, then the currency
 *   the row says the line trades in, then, of several, the lines the user holds, the ticker,
 *   and age); and when no line can be the identity's, a new instrument with the same ISIN.
 * - A FIGI or CUSIP names one listing: one that another instrument holds than the one chosen, or
 *   than the new line about to be made, is CONTRADICTORY, and is never copied onto a second
 *   instrument.
 * - Two instruments named by the identity's strong identifiers (ISIN, CUSIP, FIGI) that are not
 *   all lines of its ISIN, or two named by its contract ids, are AMBIGUOUS.
 * - A strong identifier and a contract id that name two different instruments are CONTRADICTORY:
 *   the broker's own id says it is another instrument (WP22, review finding 1). So is a contract
 *   id that names an instrument which is no line of the identity's ISIN.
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
 *   instrument claims (a `SHARED_TICKER_ALIAS_TYPE` marker) names the one of them the user's own
 *   ledger already holds (`options.own`), so a user's ticker-only rows stay where they were
 *   whatever another user imports later. Every instrument a ticker was left off carries a marker,
 *   and an identity that gives several tickers resolves this way only to an instrument all of
 *   them name. A user who holds none of them, or more than one, gets AMBIGUOUS with
 *   `sharedTicker`: the ticker alone cannot say which security the row is, and the row needs its
 *   ISIN.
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
 * left off. A RESOLVED lookup is `tentative` when the instrument was chosen by the user's own
 * ledger, by age, or as the single line for a row that neither states a currency nor names the
 * line by its ticker: then nothing is attached, so one user's holdings or a default never become
 * a shared alias. A choice by the user's own ledger or by age marks nothing either.
 *
 * `options.lineCurrency` says what the row establishes about the currency its line trades in
 * (`InstrumentLookupOptions`): only a trade does, and the commit passes null for every other row.
 *
 * `options.own` is the importing user's own ledger (`ownInstruments`), and `options.commitLines`
 * the lines the commit's own trades name. They only break ties the catalogue cannot; without
 * them those ties fall to the ticker, to the catalogue's own order, or are AMBIGUOUS.
 * Every caller that classifies or commits a user's rows passes it, so a check and its commit agree.
 */
export async function findInstrumentByIdentity(
  prisma: DbClient,
  given: InstrumentIdentity,
  options?: InstrumentLookupOptions,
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
        select: { id: true, isin: true, cusip: true, figi: true },
      })
    : [];
  /** Every instrument that holds this strong identifier, as an alias or as its own field. */
  const ownersOf = (alias: InstrumentAliasInput) => {
    const field = alias.aliasType as StrongIdentifierField;
    return new Set([
      ...aliasMatches.filter((match) => aliasKey(match) === aliasKey(alias)).map((match) => match.instrumentId),
      ...scalarMatches.filter((row) => row[field] !== null && normalizeStrongIdentifier(row[field] as string) === alias.aliasValue).map((row) => row.id),
    ]);
  };
  const strongMatchedIds = new Set(strongAliases.flatMap((alias) => [...ownersOf(alias)]));
  const contractMatchedIds = new Set(
    aliasMatches.filter((match) => contractKeys.has(aliasKey(match))).map((match) => match.instrumentId),
  );
  const weakMatchedIds = new Set(
    aliasMatches
      .filter((match) => !strongKeys.has(aliasKey(match)))
      .map((match) => match.instrumentId),
  );
  /** The currency the row says the line trades in (`InstrumentLookupOptions.lineCurrency`), as stated and as compared. */
  const statedCurrency = options?.lineCurrency === undefined ? identity.currency : options.lineCurrency ?? undefined;
  const tradesIn = lineCurrency(statedCurrency);

  if (contractMatchedIds.size > 1) {
    return { status: "AMBIGUOUS", instrumentIds: [...contractMatchedIds] };
  }
  const contractMatch = [...contractMatchedIds][0];
  const contradictsContract = (): InstrumentLookup => ({ status: "CONTRADICTORY", fields: [...new Set(contractAliases.map((alias) => alias.aliasType))] });

  let strongMatch: string | undefined;
  /** How a line of the ISIN was chosen; undefined outside the line rules. */
  let lineEvidence: LineEvidence | undefined;
  if (strongMatchedIds.size) {
    const lines = await linesOfIsin(prisma, [...strongMatchedIds], identity.isin);
    if (!lines) {
      // Not all lines of the identity's ISIN: strong identifiers that name two instruments cannot say which.
      if (strongMatchedIds.size > 1) return { status: "AMBIGUOUS", instrumentIds: [...strongMatchedIds] };
      strongMatch = [...strongMatchedIds][0];
    } else if (contractMatch) {
      // The broker's own id names the line; one that is no line of this ISIN contradicts it (below).
      strongMatch = strongMatchedIds.has(contractMatch) ? contractMatch : lines[0].id;
    } else {
      // Undefined: the catalogue knows the ISIN but holds no line this identity can be, so it
      // becomes a new line (the unknown-identifier path below, which also finds nothing).
      const picked = await pickLine(lines, identity, tradesIn, contractAliases, aliasMatches, options?.own, options?.commitLines);
      strongMatch = picked?.id;
      lineEvidence = picked?.evidence;
    }
  }
  if (strongMatch && contractMatch && strongMatch !== contractMatch) return contradictsContract();

  const owned = new Set(aliasMatches.map(aliasKey));
  const unowned = () => aliases.filter((alias) => !owned.has(aliasKey(alias)));
  /**
   * A FIGI or CUSIP names one listing. One that another instrument holds than the one chosen (or
   * than the new one about to be made) contradicts the choice: a contract id on one line of an
   * ISIN and a FIGI on its sibling, say. Never copied onto a second instrument.
   */
  const listingHeldElsewhere = (chosen: string | undefined) =>
    strongAliases.filter((alias) => {
      if (alias.aliasType === "isin") return false;
      const owners = ownersOf(alias);
      return owners.size > 0 && (chosen === undefined || !owners.has(chosen));
    });

  let instrumentId: string | undefined;
  /** Found by a contract id alone: strong identifiers it already holds otherwise are left off, not a contradiction. */
  let byContractOnly = false;
  /** Tickers the identity was resolved past because the user's own ledger says which instrument they mean. */
  let sharedKeys: Set<string> | undefined;
  let settledShared: { ticker: string; claimantIds: string[] } | undefined;
  /** Chosen by the user's own ledger, by age, or by default: no alias of the identity is attached. */
  let tentative: "own" | "age" | "default" | undefined = lineEvidence === "own" ? "own" : lineEvidence === "age" ? "age" : lineEvidence === "only" ? "default" : undefined;
  if (strongAliases.length) {
    instrumentId = strongMatch ?? contractMatch;
    byContractOnly = !strongMatch && Boolean(contractMatch);
    if (!instrumentId) {
      // A strong identifier the catalogue does not know, or a line of a known ISIN it does not
      // hold. A symbol held by another instrument is no reason to refuse it: two instruments may
      // share a ticker (two exchanges, or a broker that reused its ticker), and one user's file
      // must not decide what another user can import. The new instrument is created without the
      // aliases another instrument holds, so the ticker stays on one row; a broker's ticker left
      // off is reported, and every ticker left off is marked as shared (`markSharedTickers`).
      const elsewhere = listingHeldElsewhere(undefined);
      if (elsewhere.length) return { status: "CONTRADICTORY", fields: elsewhere.map((alias) => alias.aliasType) };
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
      const found = symbolAliases.length
        ? await prisma.instrumentAlias.findMany({
            where: {
              aliasType: SHARED_TICKER_ALIAS_TYPE,
              OR: symbolAliases.flatMap((alias) => [
                { source: alias.source, aliasValue: alias.aliasValue },
                { source: alias.source, aliasValue: { startsWith: `${alias.aliasValue}${SHARED_TICKER_SEPARATOR}` } },
              ]),
            },
            select: { source: true, aliasValue: true, instrumentId: true },
            orderBy: [{ source: "asc" }, { aliasValue: "asc" }],
          })
        : [];
      // Exactly the identity's tickers: a prefix search reads `_` in a value as any character.
      const markers = found.filter((marker) => symbolAliases.some((alias) => alias.source === marker.source && sharedTickerOf(marker.aliasValue) === alias.aliasValue));
      if (markers.length) {
        // The ticker alone cannot say which security the row is. The user's own ledger can: one
        // that already holds exactly one of the instruments the ticker names keeps resolving to
        // it, so what another user imported later changes nothing for this one. Every ticker the
        // identity gives must name that instrument: the claimants of each (its holder and the
        // instruments marked for it) are taken separately, and only an instrument all of them
        // name is a candidate.
        const claimants: Array<Set<string>> = [];
        for (const alias of symbolAliases) {
          const ids = new Set([
            ...aliasMatches.filter((match) => aliasKey(match) === aliasKey(alias)).map((match) => match.instrumentId),
            ...markers.filter((marker) => marker.source === alias.source && sharedTickerOf(marker.aliasValue) === alias.aliasValue).map((marker) => marker.instrumentId),
          ]);
          if (ids.size) claimants.push(ids);
        }
        const everyone = [...new Set(claimants.flatMap((ids) => [...ids]))];
        const candidates = everyone.filter((id) => claimants.every((ids) => ids.has(id)));
        const own = candidates.length && options?.own ? await options.own(candidates) : undefined;
        const mine = own ? candidates.filter((id) => own.has(id)) : [];
        const sharedTicker = sharedTickerOf(markers[0].aliasValue).split(":")[0];
        if (mine.length !== 1) {
          return { status: "AMBIGUOUS", instrumentIds: everyone, sharedTicker, compatibleIds: candidates };
        }
        instrumentId = mine[0];
        tentative = "own";
        settledShared = { ticker: sharedTicker, claimantIds: candidates };
        sharedKeys = new Set(markers.map((marker) => aliasKey({ source: marker.source, aliasType: "symbol", aliasValue: sharedTickerOf(marker.aliasValue) })));
      }
    }
    if (!instrumentId) {
      if (weakMatchedIds.size > 1) {
        return { status: "AMBIGUOUS", instrumentIds: [...weakMatchedIds] };
      }
      instrumentId = [...weakMatchedIds][0];
    }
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

  const elsewhere = listingHeldElsewhere(instrumentId);
  if (elsewhere.length) return { status: "CONTRADICTORY", fields: elsewhere.map((alias) => alias.aliasType) };

  // A catalogue broker's ticker another instrument holds: when that instrument is another
  // security by an identifier, the identifier that found this one decides, and the ticker is left
  // off and reported; otherwise it stays a conflict to review. A ticker marked as shared that the
  // user's own ledger settled is no conflict: it stays where it is and is not attached here.
  const settled = sharedKeys;
  const tickers = await brokerTickersHeldElsewhere(
    prisma,
    settled ? aliasMatches.filter((match) => !settled.has(aliasKey(match))) : aliasMatches,
    { strongAliases, strongKeys, contractAliases, contractKeys },
    instrumentId,
  );
  if (tickers.contradictory.length) return { status: "CONTRADICTORY", fields: tickers.contradictory };
  const { unattached } = tickers;

  const instrument = await prisma.instrument.findUniqueOrThrow({
    where: { id: instrumentId },
    select: {
      isin: true,
      cusip: true,
      figi: true,
      currency: true,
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

  if (tentative) {
    const unheldTickers = aliases.filter((alias) => isSymbolAlias(alias) && aliasOwner.get(aliasKey(alias)) !== instrumentId).map(aliasKey);
    return {
      status: "RESOLVED",
      instrumentId,
      aliasesToAttach: [],
      tentative,
      ...(unattached.length ? { unattached } : {}),
      ...(settledShared ? { settledShared } : {}),
      ...(unheldTickers.length ? { unheldTickers } : {}),
    };
  }

  // An instrument that states no currency learns it from a row that says what it trades in and
  // that names it on evidence (never from a tentative choice, above).
  const fillCurrency = !instrument.currency && statedCurrency ? statedCurrency : undefined;
  const aliasesToAttach = aliases.filter((alias) => !aliasOwner.has(aliasKey(alias)) && !leftOff.has(aliasKey(alias)));
  return { status: "RESOLVED", instrumentId, aliasesToAttach, ...(unattached.length ? { unattached } : {}), ...(fillCurrency ? { fillCurrency } : {}) };
}

type Line = {
  id: string;
  symbol: string | null;
  currency: string | null;
  figi: string | null;
  cusip: string | null;
  createdAt: Date;
  aliases: Array<{ source: string; aliasType: string; aliasValue: string }>;
};

/**
 * How `pickLine` chose a line. `listing` (its FIGI or CUSIP), `brokerTicker` (the broker's own
 * ticker for it), `currency` (the one line trading in the row's currency), `claim` (the one line
 * of unknown currency that no broker has named by a contract id, which the row's currency then
 * names), and `ticker` (the one line known by the row's ticker, when the user holds it or holds
 * no line of the security) are evidence the catalogue holds or the file gives. `only` (the single
 * line, with no currency to compare), `own` (the user's ledger and the commit's trades), and `age`
 * are not: a line chosen that way gets no alias of the identity attached, and for `own` and `age`
 * nothing is marked either.
 */
type LineEvidence = "listing" | "brokerTicker" | "currency" | "claim" | "ticker" | "only" | "own" | "age";

/**
 * The instruments the identity's strong identifiers found, when every one of them is a line of
 * the identity's ISIN (it holds that ISIN as its field or a canonical alias); null when the
 * identity has no ISIN or one of them is not. One ISIN names one security, and a security can
 * trade on several lines (the same fund quoted in dollars and in pounds, each with its own
 * ticker, price, and broker position), so several instruments may share it. Oldest first.
 */
async function linesOfIsin(prisma: DbClient, instrumentIds: string[], givenIsin: string | undefined): Promise<Line[] | null> {
  const isin = normalizedStrongIdentifier(givenIsin);
  if (!isin) return null;
  const rows = await prisma.instrument.findMany({
    where: { id: { in: instrumentIds } },
    select: {
      id: true,
      symbol: true,
      isin: true,
      cusip: true,
      figi: true,
      currency: true,
      createdAt: true,
      aliases: {
        where: {
          OR: [
            { source: "canonical", aliasType: { in: [...strongIdentifierFields, "symbol"] } },
            { source: { not: "canonical" }, aliasType: { in: [...CONTRACT_ID_ALIAS_TYPES] } },
          ],
        },
        select: { source: true, aliasType: true, aliasValue: true },
      },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const isLine = (row: (typeof rows)[number]) =>
    knownStrongValues({ ...row, aliases: row.aliases.filter((alias) => alias.source === "canonical") }, "isin").has(isin);
  return rows.length === instrumentIds.length && rows.every(isLine) ? rows : null;
}

/**
 * Which line of its ISIN an identity without a matching contract id is, and on what evidence
 * (`LineEvidence`), or undefined when it is none of them and becomes a new line. `lines` are
 * oldest first; `tradesIn` is the currency the row says the line trades in, if it says.
 *
 * - A line that holds a contract id of a broker the identity names one of is another contract of
 *   that broker (none of the identity's matched), so it is not this identity's line.
 * - Of the rest, the one line that holds the identity's FIGI or CUSIP, or the broker's own ticker
 *   for it (a broker's ticker names one line within that broker, whatever a row of it states), is
 *   the line.
 * - Otherwise a stated currency decides: the lines trading in it (pence as pounds). When there is
 *   none, the single line whose currency no file has stated, that no broker has named by a
 *   contract id, and whose ticker (if both have one) is the identity's, is claimed; otherwise the
 *   identity is a new line. Two tickers under one ISIN are two lines, so a line known under
 *   another ticker is never claimed, and one a broker holds under a contract id is never joined
 *   this way: its broker says what it trades in.
 * - With no currency stated, every line that can be the identity's is a candidate.
 * - An identity with a contract id joins a line only on evidence of that line (the listing's
 *   identifier, the broker's own ticker for it, or the single line in its stated currency), never
 *   by a claim, the bare ticker, or default: its contract id would be attached, and a contract id
 *   is the broker's exact name for one line.
 * - A security's one candidate line is the line. Several lines in a trade's currency are told
 *   apart by the ticker the trade names (a trade is how a line comes to be held), then by the one
 *   the user holds, then by age. For a row that states no currency the lines the user holds come
 *   first: those their ledger already has rows on (`own`) and those this commit's trades name
 *   (`commitLines`). Such a row is of a line its user holds, so a ticker another user's import
 *   attached to a sibling line does not move it while they hold one line. The identity's ticker
 *   tells the held lines apart, or all of them when the user holds none; then the single held
 *   line; and last age: the oldest, which no later import can change.
 */
async function pickLine(
  lines: Line[],
  identity: InstrumentIdentity,
  tradesIn: string | undefined,
  contractAliases: InstrumentAliasInput[],
  aliasMatches: Array<InstrumentAliasInput & { instrumentId: string }>,
  own: OwnInstruments | undefined,
  commitLines: ReadonlySet<string> | undefined,
): Promise<{ id: string; evidence: LineEvidence } | undefined> {
  const contractTypeKeys = new Set(contractAliases.map((alias) => `${alias.source}\u0000${alias.aliasType}`));
  const isContract = (alias: Line["aliases"][number]) => alias.source !== "canonical" && CONTRACT_ID_ALIAS_TYPES.has(alias.aliasType);
  const eligible = lines.filter((line) => !line.aliases.some((alias) => contractTypeKeys.has(`${alias.source}\u0000${alias.aliasType}`)));
  if (!eligible.length) return undefined;
  const eligibleIds = new Set(eligible.map((line) => line.id));
  const only = (ids: Iterable<string>) => {
    const found = [...new Set(ids)].filter((id) => eligibleIds.has(id));
    return found.length === 1 ? found[0] : undefined;
  };

  // The listing's own identifier, or the broker's own ticker for it.
  const listingFields = (["figi", "cusip"] as const).flatMap((field) => {
    const value = normalizedStrongIdentifier(identity[field]);
    return value ? [{ field, value }] : [];
  });
  const byListing = only(
    eligible
      .filter((line) =>
        listingFields.some(({ field, value }) => knownStrongValues({ isin: null, cusip: line.cusip, figi: line.figi, aliases: line.aliases.filter((alias) => alias.source === "canonical") }, field).has(value)),
      )
      .map((line) => line.id),
  );
  if (byListing) return { id: byListing, evidence: "listing" };
  const byBrokerTicker = only(aliasMatches.filter((match) => match.source !== "canonical" && isSymbolAlias(match)).map((match) => match.instrumentId));
  if (byBrokerTicker) return { id: byBrokerTicker, evidence: "brokerTicker" };
  const inCurrency = tradesIn ? eligible.filter((line) => lineCurrency(line.currency) === tradesIn) : [];
  if (contractAliases.length) {
    // Its contract id would be attached, and a contract id names one line exactly: nothing weaker
    // than the listing's identifier, the broker's own ticker for the line, or the single line in
    // its stated currency joins it to a line. It never claims a line of unknown currency.
    return inCurrency.length === 1 ? { id: inCurrency[0].id, evidence: "currency" } : undefined;
  }

  let pool = eligible;
  if (tradesIn) {
    pool = inCurrency;
    if (!pool.length) {
      const ticker = identity.symbol?.split(":")[0];
      const tickersOf = (line: Line) =>
        new Set([line.symbol, ...line.aliases.filter((alias) => alias.source === "canonical" && alias.aliasType === "symbol").map((alias) => alias.aliasValue)].flatMap((value) => (value ? [value.split(":")[0]] : [])));
      const unclaimed = eligible.filter((line) => {
        if (lineCurrency(line.currency) || line.aliases.some(isContract)) return false;
        const known = tickersOf(line);
        return !ticker || known.size === 0 || known.has(ticker);
      });
      return unclaimed.length === 1 ? { id: unclaimed[0].id, evidence: "claim" } : undefined;
    }
    if (pool.length === 1) return { id: pool[0].id, evidence: "currency" };
  }
  const tickerHolders = new Set(aliasMatches.filter((match) => match.source === "canonical" && isSymbolAlias(match)).map((match) => match.instrumentId));
  const byTicker = pool.filter((line) => tickerHolders.has(line.id) || (identity.symbol !== undefined && line.symbol === identity.symbol));
  if (pool.length === 1) return { id: pool[0].id, evidence: byTicker.length === 1 ? "ticker" : "only" };

  // Several lines. Those the user holds come first: the ledger's, and the lines this commit's
  // trades name, so a row of a line the user is only now starting to trade finds it by its ticker
  // and does not go to the sibling they hold. A ticker that names a line the user does not hold
  // decides nothing while they hold another: another user's import may have attached it since.
  const mine = own ? await own(pool.map((line) => line.id)) : new Set<string>();
  const held = pool.filter((line) => mine.has(line.id) || commitLines?.has(line.id) === true);
  // A trade is different: it is how a line comes to be held, so the ticker it names decides.
  if (byTicker.length === 1 && (tradesIn !== undefined || !held.length || held.includes(byTicker[0]))) return { id: byTicker[0].id, evidence: "ticker" };
  if (held.length === 1) return { id: held[0].id, evidence: "own" };
  if (held.length > 1) {
    const heldByTicker = held.filter((line) => byTicker.includes(line));
    return heldByTicker.length === 1 ? { id: heldByTicker[0].id, evidence: "own" } : { id: held[0].id, evidence: "age" };
  }
  return { id: pool[0].id, evidence: "age" };
}

/** Whether two instruments are lines of one security: they hold an ISIN in common (as a field or a canonical alias). */
async function linesOfOneSecurity(prisma: DbClient, left: string, right: string): Promise<boolean> {
  const rows = await prisma.instrument.findMany({
    where: { id: { in: [left, right] } },
    select: { id: true, isin: true, cusip: true, figi: true, aliases: { where: { source: "canonical", aliasType: "isin" }, select: { aliasType: true, aliasValue: true } } },
  });
  if (rows.length !== 2) return false;
  const [first, second] = rows.map((row) => knownStrongValues(row, "isin"));
  return [...first].some((isin) => second.has(isin));
}

/**
 * Notes, for a commit's last check, the tickers an identity gives with an identifier that the
 * instrument its stored row is on does not hold (`InstrumentLookupOptions.tentativeTickers`): the
 * row is in the ledger already, wherever the catalogue would put it today.
 */
export async function noteTickersNotHeldBy(prisma: DbClient, given: InstrumentIdentity, instrumentId: string, into: Map<string, string> | undefined): Promise<void> {
  if (!into) return;
  const identity = normalizeInstrumentIdentity(given);
  if (!directStrongAliases(identity).length) return;
  const tickers = instrumentAliases(identity).filter(isSymbolAlias);
  if (!tickers.length) return;
  const held = await prisma.instrumentAlias.findMany({
    where: { instrumentId, OR: tickers.map((alias) => ({ source: alias.source, aliasType: alias.aliasType, aliasValue: alias.aliasValue })) },
    select: { source: true, aliasType: true, aliasValue: true },
  });
  const heldKeys = new Set(held.map(aliasKey));
  for (const alias of tickers) if (!heldKeys.has(aliasKey(alias))) into.set(aliasKey(alias), instrumentId);
}

/**
 * Notes, for a commit's last check, the tickers an identity gave with an identifier that the
 * instrument its row is on does not hold (a tentative choice): `InstrumentLookupOptions.tentativeTickers`.
 */
export function noteTentativeTickers(given: InstrumentIdentity, lookup: InstrumentLookup, into: Map<string, string> | undefined): void {
  if (!into || lookup.status !== "RESOLVED" || !lookup.tentative || !lookup.unheldTickers?.length) return;
  if (!directStrongAliases(normalizeInstrumentIdentity(given)).length) return;
  for (const key of lookup.unheldTickers) into.set(key, lookup.instrumentId);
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
    data: heldElsewhere.map((alias) => ({ instrumentId, source: alias.source, aliasType: SHARED_TICKER_ALIAS_TYPE, aliasValue: `${alias.aliasValue}${SHARED_TICKER_SEPARATOR}${instrumentId}` })),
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

/**
 * The last look at an identity a commit resolved, once everything the commit writes to the
 * catalogue is written: it must still resolve, and to the instrument its rows were stored on.
 *
 * - A ticker named alone that became shared meanwhile is AMBIGUOUS and refused.
 * - So is one the user's own ledger settled when the commit also stores rows on another of the
 *   ticker's instruments (`stored`): after the commit the ledger holds both, and the ticker-only
 *   rows could no longer be told apart on a second upload. Those rows need their ISIN.
 * - A ticker named alone that another row of the commit named with an identifier, for an
 *   instrument that does not hold it (`tentativeTickers`), is refused when the two rows went to
 *   instruments that are not lines of one security: one holding would be split in two. (On a
 *   sibling line that holds the ticker it is that line's row.)
 * - An identity that now resolves to another instrument than `instrumentId` was resolved before a
 *   later row of the commit added a line that fits it better. Its rows are on the earlier
 *   instrument, so the commit is refused; nothing is written.
 */
export async function assertIdentityStillResolves(
  prisma: Prisma.TransactionClient,
  given: InstrumentIdentity,
  expected: { instrumentId: string; stored: ReadonlySet<string>; tentativeTickers: ReadonlyMap<string, string> },
  options?: InstrumentLookupOptions,
): Promise<void> {
  const identity = assertCatalogueIdentity(given);
  const found = await findInstrumentByIdentity(prisma, identity, options);
  if (found.status === "AMBIGUOUS") throw ambiguousInstrumentError(found.sharedTicker);
  if (found.status === "CONTRADICTORY") throw contradictoryInstrumentError(found.fields);
  if (found.status === "RESOLVED" && found.settledShared?.claimantIds.some((id) => id !== found.instrumentId && expected.stored.has(id))) {
    throw ambiguousInstrumentError(found.settledShared.ticker);
  }
  const normalized = normalizeInstrumentIdentity(identity);
  const aliases = instrumentAliases(normalized);
  if (!directStrongAliases(normalized).length && !aliases.some(isContractIdAlias)) {
    let elsewhere: InstrumentAliasInput | undefined;
    for (const alias of aliases.filter(isSymbolAlias)) {
      const other = expected.tentativeTickers.get(aliasKey(alias));
      if (other === undefined || other === expected.instrumentId) continue;
      if (await linesOfOneSecurity(prisma, other, expected.instrumentId)) continue;
      elsewhere = alias;
      break;
    }
    if (elsewhere) {
      throw Object.assign(
        new Error(
          `The ticker ${elsewhere.aliasValue.split(":")[0]} is named in this import with an identifier, for one instrument, and alone, for another, so the rows that name it alone need their ISIN.`,
        ),
        { status: 409 },
      );
    }
  }
  if (found.status !== "RESOLVED" || found.instrumentId !== expected.instrumentId) {
    throw Object.assign(
      new Error(
        `Rows naming ${given.symbol ?? given.isin ?? given.name ?? "an instrument"} were matched to one instrument and, after a later row of the same import, fit another line of the same security better. Import the rows that trade it first, or give those rows the line's own identifier.`,
      ),
      { status: 409 },
    );
  }
}

export async function resolveInstrument(
  prisma: Prisma.TransactionClient,
  given: InstrumentIdentity | undefined,
  options?: InstrumentLookupOptions,
): Promise<Instrument | null> {
  return (await resolveInstrumentWithNotes(prisma, given, options)).instrument;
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
  options?: InstrumentLookupOptions,
): Promise<{ instrument: Instrument | null; unattached: UnattachedTicker[] }> {
  if (!given) return { instrument: null, unattached: [] };
  // Everything below uses the identity that passed the check, in the form it was checked in.
  const identity = assertCatalogueIdentity(given);

  const initial = await findInstrumentByIdentity(prisma, identity, options);
  if (initial.status === "AMBIGUOUS") throw ambiguousInstrumentError(initial.sharedTicker);
  if (initial.status === "CONTRADICTORY") {
    throw contradictoryInstrumentError(initial.fields);
  }
  if (initial.status === "RESOLVED" && initial.tentative) {
    // Chosen by the user's own ledger, by age, or by default: no alias is attached. A caller that
    // commits several rows is told which tickers the identity gave that the instrument does not
    // hold, so a row naming one of them alone is not sent elsewhere unnoticed.
    noteTentativeTickers(identity, initial, options?.tentativeTickers);
    if (initial.tentative === "default") await markSharedTickers(prisma, initial.instrumentId, identity);
    return { instrument: await prisma.instrument.findUniqueOrThrow({ where: { id: initial.instrumentId } }), unattached: initial.unattached ?? [] };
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
    if (initial.fillCurrency) {
      // Only where none is stated: two rows of one commit may both find the line without one.
      await prisma.instrument.updateMany({ where: { id: initial.instrumentId, currency: null }, data: { currency: initial.fillCurrency } });
    }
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
  // An instrument states the currency it trades in, and only a row that establishes it may say
  // so (`InstrumentLookupOptions.lineCurrency`): a dividend's currency is what was paid.
  const currency = options?.lineCurrency === undefined ? identity.currency : options.lineCurrency ?? undefined;
  if (options?.create === false) {
    throw Object.assign(new Error(`The instrument ${identity.symbol ?? identity.isin ?? identity.name ?? ""} is not in the catalogue, and this import may not add one.`.replace("  ", " ")), { status: 409 });
  }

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
      currency,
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
