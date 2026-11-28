import type { Instrument, Prisma, PrismaClient } from "@prisma/client";
import { checkInstrumentText } from "@/lib/ledger/identifiers";
import { isCatalogueInstitution } from "@/lib/ledger/institutions";
import type { InstrumentIdentity } from "@/lib/ledger/types";

type DbClient = PrismaClient | Prisma.TransactionClient;

type InstrumentAliasInput = {
  source: string;
  aliasType: string;
  aliasValue: string;
};

type ResolvedInstrumentLookup = {
  status: "RESOLVED";
  instrumentId: string;
  aliasesToAttach: InstrumentAliasInput[];
};

export type InstrumentLookup =
  /** No instrument has this identity. `aliasesToAttach`: the identity's aliases no other instrument holds, for a new instrument. */
  | { status: "UNRESOLVED"; aliasesToAttach: InstrumentAliasInput[] }
  | ResolvedInstrumentLookup
  | { status: "AMBIGUOUS"; instrumentIds: string[] }
  | { status: "CONTRADICTORY"; fields: string[] };

const strongIdentifierFields = ["isin", "cusip", "figi"] as const;
type StrongIdentifierField = (typeof strongIdentifierFields)[number];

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

export async function findInstrumentByIdentity(
  prisma: DbClient,
  identity: InstrumentIdentity,
): Promise<InstrumentLookup> {
  const strongAliases = directStrongAliases(identity);
  const strongKeys = new Set(strongAliases.map(aliasKey));
  const aliases = instrumentAliases(identity);
  if (!aliases.length) return { status: "UNRESOLVED", aliasesToAttach: [] };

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
  const weakMatchedIds = new Set(
    aliasMatches
      .filter((match) => !strongKeys.has(aliasKey(match)))
      .map((match) => match.instrumentId),
  );

  if (strongMatchedIds.size > 1) {
    return { status: "AMBIGUOUS", instrumentIds: [...strongMatchedIds] };
  }

  const owned = new Set(aliasMatches.map(aliasKey));
  const unowned = () => aliases.filter((alias) => !owned.has(aliasKey(alias)));

  let instrumentId: string | undefined;
  if (strongAliases.length) {
    instrumentId = [...strongMatchedIds][0];
    if (!instrumentId) {
      // A strong identifier the catalogue does not know. A bare symbol held by another instrument
      // is no reason to refuse it: two instruments may share a ticker (two exchanges), and one
      // user's file must not decide what another user can import (review 2, finding 2). The new
      // instrument is created without the aliases another instrument holds, so a symbol-only file
      // still resolves to one row. A broker's own alias for another instrument (a catalogue broker's
      // ticker or instrument id) still contradicts the identifier: that is the broker saying it is
      // a different instrument, and it stays a conflict to review.
      const brokerOwned = aliasMatches.some((match) => !strongKeys.has(aliasKey(match)) && match.source !== "canonical");
      if (!brokerOwned) return { status: "UNRESOLVED", aliasesToAttach: unowned() };
      return {
        status: "CONTRADICTORY",
        fields: strongAliases.map((alias) => alias.aliasType),
      };
    }
  } else {
    if (weakMatchedIds.size > 1) {
      return { status: "AMBIGUOUS", instrumentIds: [...weakMatchedIds] };
    }
    instrumentId = [...weakMatchedIds][0];
    if (!instrumentId) return { status: "UNRESOLVED", aliasesToAttach: unowned() };
  }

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
  const contradictoryFields = strongAliases.flatMap((alias) => {
    const field = alias.aliasType as StrongIdentifierField;
    const owner = aliasOwner.get(aliasKey(alias));
    if (owner === instrumentId) return [];
    const known = knownStrongValues(instrument, field);
    return known.size && !known.has(normalizeStrongIdentifier(alias.aliasValue))
      ? [field]
      : [];
  });
  if (contradictoryFields.length) {
    return { status: "CONTRADICTORY", fields: contradictoryFields };
  }

  const aliasesToAttach = aliases.filter((alias) => {
    const owner = aliasOwner.get(aliasKey(alias));
    if (owner === instrumentId) return false;
    if (owner) return false;
    return strongKeys.has(aliasKey(alias)) || !strongAliases.length || strongMatchedIds.size === 1;
  });
  return { status: "RESOLVED", instrumentId, aliasesToAttach };
}

function ambiguousInstrumentError() {
  return Object.assign(
    new Error("Instrument aliases resolve to multiple instruments"),
    { status: 409 },
  );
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
 * The last check before anything reaches the shared catalogue: a symbol, ISIN, or name not of
 * its shape is refused (formats already hold such rows out; this covers every other caller).
 */
function assertCatalogueText(identity: InstrumentIdentity) {
  const checked = checkInstrumentText({ symbol: identity.symbol, isin: identity.isin, name: identity.name });
  if (!checked.ok) throw Object.assign(new Error(`${checked.reason}, so it is not added to the instrument catalogue.`), { status: 400 });
}

export async function resolveInstrument(
  prisma: Prisma.TransactionClient,
  identity: InstrumentIdentity | undefined,
): Promise<Instrument | null> {
  if (!identity) return null;
  assertCatalogueText(identity);

  const initial = await findInstrumentByIdentity(prisma, identity);
  if (initial.status === "AMBIGUOUS") throw ambiguousInstrumentError();
  if (initial.status === "CONTRADICTORY") {
    throw contradictoryInstrumentError(initial.fields);
  }
  if (initial.status === "RESOLVED") {
    const inserted = await attachAliases(
      prisma,
      initial.instrumentId,
      initial.aliasesToAttach,
    );
    if (inserted.length !== initial.aliasesToAttach.length) {
      throw retryInstrumentResolution();
    }
    return prisma.instrument.findUniqueOrThrow({
      where: { id: initial.instrumentId },
    });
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
      currency: identity.currency,
      assetType: identity.assetType,
    },
  });
  const fresh = initial.aliasesToAttach;
  if (!fresh.length) return candidate;

  const inserted = await attachAliases(prisma, candidate.id, fresh);
  if (inserted.length !== fresh.length) {
    throw retryInstrumentResolution();
  }
  return candidate;
}
