/**
 * The services' injectable dependencies.
 *
 * `getValuationState()` and `loadBaseCurrencySeries()` come from the valuation package.
 * Tests inject their own (a seeded snapshot has no real inputs fingerprint, so the real state
 * function would report it as stale).
 */
import type { PrismaClient } from "@prisma/client";
import type { LocalDate } from "@/lib/analytics/types";
import type { Decimal } from "@/lib/decimal";
import { prisma as defaultPrisma } from "@/lib/prisma";
import { getValuationState, type ValuationState } from "@/lib/valuation/persist";
import { loadBaseCurrencySeries, type BaseCurrencyLiveUse, type BaseCurrencySeriesLive } from "@/lib/valuation/reference-series";
import type { VaultContext } from "@/lib/vault/context";

export type ValuationStateSnapshot = ValuationState;

/**
 * Daily, calendar-filled close of a listing converted to `base`; `live` on the valuation-date point
 * names the live inputs it used (WP31), absent when it used none.
 */
export type BaseCurrencyClose = { date: LocalDate; close: Decimal; stale: boolean; live?: BaseCurrencyLiveUse };

export type GetValuationState = (prisma: PrismaClient, vault: VaultContext) => Promise<ValuationStateSnapshot>;
export type LoadBaseCurrencySeries = (
  prisma: PrismaClient,
  marketSymbolId: string,
  base: string,
  from: LocalDate,
  to: LocalDate,
  /** With `live` and `to` its valuation date: the last day takes the listing's live quote and the build's live rates (WP31, `BaseCurrencySeriesLive`). */
  opts?: { live?: BaseCurrencySeriesLive }
) => Promise<BaseCurrencyClose[]>;

export type AnalyticsDeps = {
  prisma: PrismaClient;
  getValuationState: GetValuationState;
  loadBaseCurrencySeries: LoadBaseCurrencySeries;
  now: () => Date;
};

function defaults(): AnalyticsDeps {
  return {
    prisma: defaultPrisma,
    getValuationState,
    loadBaseCurrencySeries,
    now: () => new Date()
  };
}

let current: AnalyticsDeps | null = null;

export function analyticsDeps(): AnalyticsDeps {
  if (!current) current = defaults();
  return current;
}

/** Tests inject a Prisma client, fake valuation functions, or a fixed clock. */
export function setAnalyticsDeps(overrides: Partial<AnalyticsDeps>): void {
  current = { ...analyticsDeps(), ...overrides };
}

export function resetAnalyticsDeps(): void {
  current = null;
}
