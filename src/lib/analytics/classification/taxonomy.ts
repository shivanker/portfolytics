/**
 * Classification taxonomy (TECH_PLAN 6.1). Values are TEXT in the database, validated here,
 * so the taxonomy can grow without a migration. Labels travel to the UI inside the DTOs
 * (`DiversificationData.classificationOptions` and slice labels), never by importing this file
 * in client code.
 */
import { z } from "zod";
import { zIsoDateTime } from "@/lib/zod-compat";
import type { AccountType, ClassificationField, Dimension, InstrumentTypeBucket } from "@/lib/analytics/types";
import { CASH_BUCKET, UNCLASSIFIED_BUCKET } from "@/lib/analytics/types";

export const ASSET_CLASSES = ["EQUITY", "BOND", "CASH", "COMMODITY", "PROPERTY", "MULTI_ASSET", "CRYPTO", "OTHER", "UNCLASSIFIED"] as const;
export const VEHICLES = ["STOCK", "ETF", "ETC", "FUND", "INVESTMENT_TRUST", "OTHER", "UNCLASSIFIED"] as const;
export const SECTORS = [
  "COMMUNICATION_SERVICES",
  "CONSUMER_DISCRETIONARY",
  "CONSUMER_STAPLES",
  "ENERGY",
  "FINANCIALS",
  "HEALTH_CARE",
  "INDUSTRIALS",
  "INFORMATION_TECHNOLOGY",
  "MATERIALS",
  "REAL_ESTATE",
  "UTILITIES",
  "DIVERSIFIED",
  // Non-equity buckets, so gold, commodity funds and bonds are not lumped as "Not applicable".
  "PRECIOUS_METALS",
  "COMMODITIES",
  "FIXED_INCOME",
  // Kept valid for overrides saved before the non-equity buckets existed.
  "NOT_APPLICABLE",
  "UNCLASSIFIED"
] as const;
export const REGIONS = ["US", "UK", "EUROPE_EX_UK", "JAPAN", "ASIA_PACIFIC_EX_JAPAN", "EMERGING", "GLOBAL", "GLOBAL_EX_US", "OTHER", "UNCLASSIFIED"] as const;

export type AssetClass = (typeof ASSET_CLASSES)[number];
export type Vehicle = (typeof VEHICLES)[number];
export type Sector = (typeof SECTORS)[number];
export type Region = (typeof REGIONS)[number];

export const TAXONOMY = {
  assetClass: ASSET_CLASSES,
  vehicle: VEHICLES,
  sector: SECTORS,
  region: REGIONS
} as const satisfies Record<Exclude<ClassificationField, "country">, readonly string[]>;

export const LABELS: Record<"assetClass" | "vehicle" | "instrumentType" | "sector" | "region" | "wrapper", Record<string, string>> = {
  assetClass: {
    EQUITY: "Equity",
    BOND: "Bonds",
    CASH: "Cash",
    COMMODITY: "Commodities",
    PROPERTY: "Property",
    MULTI_ASSET: "Multi-asset",
    CRYPTO: "Crypto",
    OTHER: "Other",
    UNCLASSIFIED: "Unclassified"
  },
  vehicle: {
    STOCK: "Single stock",
    ETF: "Exchange-traded fund",
    ETC: "Exchange-traded commodity",
    FUND: "Fund",
    INVESTMENT_TRUST: "Investment trust",
    OTHER: "Other",
    UNCLASSIFIED: "Unclassified",
    CASH: "Cash"
  },
  instrumentType: { STOCK: "Single stocks", FUND: "Funds and ETFs", ETC: "Exchange-traded commodities", CASH: "Cash", OTHER: "Other" },
  sector: {
    COMMUNICATION_SERVICES: "Communication services",
    CONSUMER_DISCRETIONARY: "Consumer discretionary",
    CONSUMER_STAPLES: "Consumer staples",
    ENERGY: "Energy",
    FINANCIALS: "Financials",
    HEALTH_CARE: "Health care",
    INDUSTRIALS: "Industrials",
    INFORMATION_TECHNOLOGY: "Information technology",
    MATERIALS: "Materials",
    REAL_ESTATE: "Real estate",
    UTILITIES: "Utilities",
    DIVERSIFIED: "Diversified",
    PRECIOUS_METALS: "Precious metals",
    COMMODITIES: "Commodities",
    FIXED_INCOME: "Fixed income",
    NOT_APPLICABLE: "Not applicable",
    UNCLASSIFIED: "Unclassified",
    CASH: "Cash"
  },
  region: {
    US: "United States",
    UK: "United Kingdom",
    EUROPE_EX_UK: "Europe ex UK",
    JAPAN: "Japan",
    ASIA_PACIFIC_EX_JAPAN: "Asia Pacific ex Japan",
    EMERGING: "Emerging markets",
    GLOBAL: "Global",
    GLOBAL_EX_US: "Global ex US",
    OTHER: "Other",
    UNCLASSIFIED: "Unclassified",
    CASH: "Cash"
  },
  wrapper: { ISA: "ISA", GIA: "General account", PENSION: "Pension", EQUITY_COMP: "Equity compensation", OTHER: "Other" } satisfies Record<AccountType, string>
};

/** Editor option lists (cash is not a choice for an instrument). */
export function classificationOptions(): Record<"assetClass" | "vehicle" | "sector" | "region", Array<{ value: string; label: string }>> {
  const list = (field: "assetClass" | "vehicle" | "sector" | "region") =>
    TAXONOMY[field].filter((value) => value !== CASH_BUCKET).map((value) => ({ value, label: LABELS[field][value] ?? value }));
  return { assetClass: list("assetClass"), vehicle: list("vehicle"), sector: list("sector"), region: list("region") };
}

export function isTaxonomyValue(field: ClassificationField, value: string): boolean {
  if (field === "country") return /^[A-Z]{2}$/.test(value);
  return (TAXONOMY[field] as readonly string[]).includes(value);
}

/** Vehicle → the coarse instrument type of the "Single stocks and funds" bar (types.ts). */
export function instrumentTypeOf(vehicle: string): InstrumentTypeBucket {
  if (vehicle === "STOCK") return "STOCK";
  if (vehicle === "ETF" || vehicle === "FUND" || vehicle === "INVESTMENT_TRUST") return "FUND";
  if (vehicle === "ETC") return "ETC";
  return "OTHER";
}

/** Label for a bucket in a classifying dimension; account-like and holding labels come from data. */
export function taxonomyLabel(dimension: Dimension, bucket: string): string {
  if (bucket === CASH_BUCKET) return "Cash";
  if (bucket === UNCLASSIFIED_BUCKET) return "Unclassified";
  if (dimension === "assetClass" || dimension === "vehicle" || dimension === "instrumentType" || dimension === "sector" || dimension === "region" || dimension === "wrapper") {
    return LABELS[dimension][bucket] ?? bucket;
  }
  return bucket;
}

const fieldValue = (field: Exclude<ClassificationField, "country">) =>
  z
    .string()
    .trim()
    .toUpperCase()
    .refine((value) => isTaxonomyValue(field, value) && value !== CASH_BUCKET, { message: `Unknown ${field} value` });

/**
 * A partial override. An omitted field is left unchanged; null clears it back to the supplied
 * classification. `expectedUpdatedAt` (the editor's `overrideUpdatedAt`) guards against
 * overwriting a newer save.
 */
export const classificationOverrideSchema = z
  .object({
    assetClass: fieldValue("assetClass").nullable().optional(),
    vehicle: fieldValue("vehicle").nullable().optional(),
    sector: fieldValue("sector").nullable().optional(),
    region: fieldValue("region").nullable().optional(),
    country: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z]{2}$/, "Country must be an ISO 3166-1 alpha-2 code")
      .nullable()
      .optional(),
    expectedUpdatedAt: zIsoDateTime().nullable().optional()
  })
  .strict()
  .refine((value) => ["assetClass", "vehicle", "sector", "region", "country"].some((key) => key in value), {
    message: "Provide at least one classification field"
  });

export type ClassificationOverrideInput = z.infer<typeof classificationOverrideSchema>;
