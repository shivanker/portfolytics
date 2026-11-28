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
  APP_URL: z.string().url().default("http://localhost:3101"),
  AUTH_SECRET: z.string().min(32).default("development-auth-secret-change-me-please"),
  DATABASE_URL: z
    .string()
    .min(1)
    .default("postgresql://portfolytics:portfolytics@localhost:5442/portfolytics?schema=public"),
  /** Bearer secret for `GET /api/cron/market-data`; without it the route refuses every call. */
  CRON_SECRET: optionalString(z.string().min(16)),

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
  DATABASE_URL: process.env.DATABASE_URL,
  CRON_SECRET: process.env.CRON_SECRET,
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

/**
 * The sign-up settings (`src/lib/security/config.ts` interprets them). Read on every call,
 * not at module load, so a changed environment (or a test's stub) takes effect at once.
 */
export type SignUpEnv = { SIGNUP_MODE?: string; SIGNUP_INVITE_CODE?: string };

export function readSignUpEnv(source: Readonly<Record<string, string | undefined>> = process.env): SignUpEnv {
  return { SIGNUP_MODE: source.SIGNUP_MODE, SIGNUP_INVITE_CODE: source.SIGNUP_INVITE_CODE };
}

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
