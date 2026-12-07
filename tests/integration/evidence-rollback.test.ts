/**
 * Rollback safety of the stated offset (docs/simplification/IMPLEMENTATION.md R1): evidence written
 * by today's code, with its offset kept in `BrokerSnapshotSet.statedOffset`, must still open and
 * export on the release before it. The broker-evidence readers here are that release's own, frozen
 * verbatim in `fixtures/pre-r1-broker-evidence.ts` (its strict payload schema and its column list,
 * which does not name `statedOffset`); the writers are today's. Today's export assembly
 * (`streamUserExport`) runs over the frozen readers. All data is synthetic.
 */
import { AccountType, PrismaClient, TransactionSource, TransactionType } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/vault/repos/broker-evidence", async (importOriginal) => {
  const today = await importOriginal<typeof import("@/lib/vault/repos/broker-evidence")>();
  const frozen = await import("./fixtures/pre-r1-broker-evidence");
  // Writes go through today's repository; every read through the previous release's.
  return { ...today, listSnapshotSets: frozen.listSnapshotSets, pageSnapshotSets: frozen.pageSnapshotSets, getSnapshotSet: frozen.getSnapshotSet, latestCompleteSets: frozen.latestCompleteSets };
});

import { streamUserExport } from "@/lib/export/user-export";
import { ingestManualSnapshot } from "@/lib/ledger/manual-snapshots";
import { insertSnapshotSet as insertToday } from "@/lib/vault/repos/broker-evidence";
import { listSnapshotSets as listFrozen, SNAPSHOT_SET_PAYLOAD as FROZEN_PAYLOAD } from "./fixtures/pre-r1-broker-evidence";
import { openColumn } from "@/lib/vault/rows";
import { seedAccount, seedTransaction } from "./helpers/ledger-seed";
import { createVaultUser } from "./helpers/vault-user";

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!testDatabaseUrl || new URL(testDatabaseUrl).pathname.replace(/^\//, "") !== "portfolytics_test") {
  throw new Error("TEST_DATABASE_URL must point to the portfolytics_test database");
}
const prisma = new PrismaClient({ datasourceUrl: testDatabaseUrl });
const EMAIL = "evidence-rollback@example.test";
const SYMBOL = "ZZROLLBK";

async function cleanUp() {
  await prisma.user.deleteMany({ where: { email: EMAIL } });
  await prisma.instrument.deleteMany({ where: { symbol: SYMBOL } });
}

beforeAll(cleanUp);
afterAll(async () => {
  await cleanUp();
  await prisma.$disconnect();
});

async function exportOf(vault: Parameters<typeof streamUserExport>[1]) {
  let text = "";
  for await (const piece of streamUserExport(prisma, vault)) text += piece;
  return JSON.parse(text) as { brokerEvidence: Array<Record<string, unknown>> };
}

describe("evidence written with a stated offset, read by the release before it", () => {
  it("opens with the previous release's strict schema and exports through today's export assembly", async () => {
    const { vault } = await createVaultUser(prisma, { email: EMAIL });
    await prisma.institution.upsert({ where: { slug: "manual" }, update: {}, create: { slug: "manual", name: "Manual" } });
    const account = await seedAccount(prisma, vault, { institutionSlug: "manual", name: "Rollback", accountType: AccountType.GIA, currency: "GBP", durableKey: "manual:rollback" });
    const instrument = await prisma.instrument.create({ data: { name: "Rollback Example plc", symbol: SYMBOL, currency: "GBP" } });
    await seedTransaction(prisma, vault, {
      accountId: account.id,
      instrumentId: instrument.id,
      source: TransactionSource.MANUAL,
      type: TransactionType.ADJUSTMENT,
      tradeDate: new Date("2026-08-03T10:00:00.000Z"),
      currency: "GBP",
      quantity: "4",
      amount: "0",
      dedupKey: "rollback-holding"
    });

    // Today's writers: a manual set typed with an offset, and a statement's set with its zone's.
    const manual = await ingestManualSnapshot({
      prisma,
      vault,
      accountId: account.id,
      content: JSON.stringify({ asOf: "2026-08-03T18:00:00+01:00", positions: [{ instrumentId: instrument.id, quantity: "4", marketValue: "40", currency: "GBP" }], cashBalances: [{ currency: "GBP", balance: "12.5" }] })
    });
    const statement = await insertToday(prisma, vault, {
      accountId: account.id,
      rawPayloadId: null,
      source: TransactionSource.CSV,
      asOf: new Date("2026-08-04T03:59:59.000Z"),
      statedOffsetMinutes: -240,
      positionsComplete: false,
      cashComplete: true,
      positions: [],
      cashBalances: [{ currency: "GBP", balance: "12.5" }]
    });
    const stored = await prisma.brokerSnapshotSet.findMany({ where: { userId: vault.userId }, orderBy: { createdAt: "asc" } });
    expect(stored.map((row) => row.statedOffset !== null)).toEqual([true, true]);

    // The payload column is exactly what the previous release wrote: its strict codec opens it.
    for (const row of stored) {
      const payload = openColumn(vault, FROZEN_PAYLOAD, { table: "BrokerSnapshotSet", column: "payload", rowId: row.id }, row.payload);
      expect(Object.keys(payload).sort()).toEqual(["accountId", "asOf", "cashBalances", "cashComplete", "positions", "positionsComplete", "source"]);
    }

    // The previous release's reader lists both sets, with their figures and no offset.
    const read = await listFrozen(prisma, vault);
    expect(read.map((set) => set.id)).toEqual([manual.snapshotSetId, statement.id]);
    expect(read[0]).toMatchObject({ source: TransactionSource.MANUAL, positionsComplete: true, cashComplete: true });
    expect(read[0].asOf.toISOString()).toBe("2026-08-03T17:00:00.000Z");
    expect(read[0].positions.map((p) => [p.quantity.toFixed(), p.marketValue?.toFixed(), p.currency])).toEqual([["4", "40", "GBP"]]);
    expect(read.every((set) => !("statedOffset" in set))).toBe(true);

    // Today's export assembly over the previous release's readers exports both sets in full.
    const exported = await exportOf(vault);
    expect(exported.brokerEvidence.map((set) => set.id)).toEqual([manual.snapshotSetId, statement.id]);
    expect(exported.brokerEvidence[0]).toMatchObject({
      accountId: account.id,
      source: "MANUAL",
      asOf: "2026-08-03T17:00:00.000Z",
      positions: [{ instrumentId: instrument.id, quantity: "4", marketValue: "40", currency: "GBP" }],
      cashBalances: [{ currency: "GBP", balance: "12.5" }]
    });
    expect(exported.brokerEvidence.every((set) => !("statedOffset" in set))).toBe(true);
  });
});
