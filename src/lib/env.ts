import { z } from "zod";

/** Treats unset and empty values (compose passes `${VAR:-}` as "") the same. */
const blankAsUndefined = (value: unknown) => (value === "" ? undefined : value);
const optionalString = (schema: z.ZodString) => z.preprocess(blankAsUndefined, schema.optional());
const withDefault = <T extends z.ZodTypeAny>(schema: T, fallback: z.input<T>) =>
  z.preprocess(blankAsUndefined, schema.default(fallback));
/** "true" enables; anything else (including unset) disables. */
const flag = (enabledValue: string) =>
  z.preprocess(blankAsUndefined, z.string().optional()).transform((value) => value === enabledValue);

/** A current Windows desktop Chrome UA; Yahoo answered 429 to the Linux equivalent. */
export const DEFAULT_YAHOO_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";

const envSchema = z.object({
  APP_URL: z.string().url().default("http://localhost:3000"),
  AUTH_SECRET: z.string().min(32).default("development-auth-secret-change-me-please"),
  SECRETS_ENCRYPTION_KEY: z.string().min(32).default("development-encryption-secret-change-me"),
  DATABASE_URL: z
    .string()
    .min(1)
    .default("postgresql://portfolytics:portfolytics@localhost:5432/portfolytics?schema=public"),
  REDIS_URL: z.string().default("redis://localhost:6379"),
  BOOTSTRAP_EMAIL: z.string().email().optional(),
  BOOTSTRAP_PASSWORD: z.string().optional(),

  // Market data (docs/analytics/TECH_PLAN.md section 10.1). Outbound fetches happen only
  // when MARKET_DATA_ENABLED is exactly "true"; compose sets it, other contexts default off.
  MARKET_DATA_ENABLED: flag("true"),
  MARKET_DATA_ALLOW_NETWORK_IN_TESTS: flag("true"),
  YAHOO_CHART_BASE_URL: withDefault(z.string().url(), "https://query1.finance.yahoo.com"),
  YAHOO_USER_AGENT: withDefault(z.string().min(1), DEFAULT_YAHOO_USER_AGENT),
  FRANKFURTER_BASE_URL: withDefault(z.string().url(), "https://api.frankfurter.dev"),
  OPENFIGI_BASE_URL: withDefault(z.string().url(), "https://api.openfigi.com"),
  /** Optional; sent only as a request header, never logged or stored. */
  OPENFIGI_API_KEY: optionalString(z.string().min(1)),
  MARKET_DATA_MIN_INTERVAL_MS: withDefault(z.coerce.number().int().min(0), 1500),

  // Temporary: "1" serves the WP0 demo fixtures from the analytics services until WP3's
  // services merge. WP5 removes it.
  ANALYTICS_DEMO_DATA: flag("1")
});

export const env = envSchema.parse({
  APP_URL: process.env.APP_URL,
  AUTH_SECRET: process.env.AUTH_SECRET,
  SECRETS_ENCRYPTION_KEY: process.env.SECRETS_ENCRYPTION_KEY,
  DATABASE_URL: process.env.DATABASE_URL,
  REDIS_URL: process.env.REDIS_URL,
  BOOTSTRAP_EMAIL: process.env.BOOTSTRAP_EMAIL,
  BOOTSTRAP_PASSWORD: process.env.BOOTSTRAP_PASSWORD,
  MARKET_DATA_ENABLED: process.env.MARKET_DATA_ENABLED,
  MARKET_DATA_ALLOW_NETWORK_IN_TESTS: process.env.MARKET_DATA_ALLOW_NETWORK_IN_TESTS,
  YAHOO_CHART_BASE_URL: process.env.YAHOO_CHART_BASE_URL,
  YAHOO_USER_AGENT: process.env.YAHOO_USER_AGENT,
  FRANKFURTER_BASE_URL: process.env.FRANKFURTER_BASE_URL,
  OPENFIGI_BASE_URL: process.env.OPENFIGI_BASE_URL,
  OPENFIGI_API_KEY: process.env.OPENFIGI_API_KEY,
  MARKET_DATA_MIN_INTERVAL_MS: process.env.MARKET_DATA_MIN_INTERVAL_MS,
  ANALYTICS_DEMO_DATA: process.env.ANALYTICS_DEMO_DATA
});

/** The market-data settings WP1's `createDefaultMarketDataProviders(env)` consumes. */
export type MarketDataEnv = Pick<
  typeof env,
  | "MARKET_DATA_ENABLED"
  | "MARKET_DATA_ALLOW_NETWORK_IN_TESTS"
  | "YAHOO_CHART_BASE_URL"
  | "YAHOO_USER_AGENT"
  | "FRANKFURTER_BASE_URL"
  | "OPENFIGI_BASE_URL"
  | "OPENFIGI_API_KEY"
  | "MARKET_DATA_MIN_INTERVAL_MS"
>;
