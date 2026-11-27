/**
 * The services' injectable dependencies.
 *
 * `getValuationState()` and `loadBaseCurrencySeries()` come from the valuation package.
 * Tests inject their own (a seeded run has no real inputs hash, so the real state function
 * would report it as stale).
 */
import type { PrismaClient, ValuationRun } from "@prisma/client";
import type { LocalDate } from "@/lib/analytics/types";
import type { Decimal } from "@/lib/decimal";
import { prisma as defaultPrisma } from "@/lib/prisma";
import { getValuationState } from "@/lib/valuation/persist";
import { loadBaseCurrencySeries } from "@/lib/valuation/reference-series";

export type ValuationStateSnapshot = {
  activeRun: ValuationRun | null;
  currentHash: string;
  isCurrent: boolean;
  running: boolean;
};

/** Daily, calendar-filled close of a listing converted to `base`. */
export type BaseCurrencyClose = { date: LocalDate; close: Decimal; stale: boolean };

export type GetValuationState = (prisma: PrismaClient, userId: string) => Promise<ValuationStateSnapshot>;
export type LoadBaseCurrencySeries = (
  prisma: PrismaClient,
  marketSymbolId: string,
  base: string,
  from: LocalDate,
  to: LocalDate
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
