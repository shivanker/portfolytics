import { z } from "zod";
import { zInteger, zUrlString } from "@/lib/zod-compat";

/**
 * The application's environment (`.env.example` lists every variable; docs/DEPLOYMENT.md says
 * how to set each one on the platform).
 *
 * Outside production every variable has a development default. A production process (any
 * `NODE_ENV=production` server: Vercel production and preview deployments, a local `next start`)
 * refuses to start when a secret is missing or is a known default or placeholder, when the
 * database or the application's own URL is not set, when demo data is switched on, or when a
 * preview deployment's database is the production database (`productionEnvironmentProblems`).
 * The check runs when this module loads and again from `src/instrumentation.ts` at server start.
 * It is skipped while `next build` collects pages, so a build needs no secrets; the Vercel build
 * checks the database on its own (`scripts/deploy-migrations.ts`). Messages name variables,
 * never values.
 *
 * Read only through this module. Prisma reads `DATABASE_URL` itself, and the Prisma CLI reads
 * `DIRECT_DATABASE_URL` for migrations (`prisma/schema.prisma`); neither value is logged.
 */

/** Treats unset and empty values (compose passes `${VAR:-}` as "") the same. */
const blankAsUndefined = (value: unknown) => (value === "" ? undefined : value);
const optionalString = (schema: z.ZodString) => z.preprocess(blankAsUndefined, schema.optional());
const withDefault = <T extends z.ZodTypeAny>(schema: T, fallback: z.input<T>) =>
  z.preprocess(blankAsUndefined, schema.prefault(fallback));
/** "true" enables; anything else (including unset) disables. */
const flag = (enabledValue: string) =>
  z.preprocess(blankAsUndefined, z.string().optional()).transform((value) => value === enabledValue);

/** A current Windows desktop Chrome UA; Yahoo answered 429 to the Linux equivalent. */
export const DEFAULT_YAHOO_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";

/** The development default for AUTH_SECRET; public, so never acceptable in production. */
export const DEVELOPMENT_AUTH_SECRET = "development-auth-secret-change-me-please";
/** Values `.env.example` ships with; public, so never acceptable in production. */
const PLACEHOLDER_SECRETS: ReadonlySet<string> = new Set([
  DEVELOPMENT_AUTH_SECRET,
  "replace-with-at-least-32-random-bytes",
  "replace-with-a-long-random-string"
]);

const envSchema = z.object({
  APP_URL: zUrlString().default("http://localhost:3101"),
  AUTH_SECRET: z.string().min(32).default(DEVELOPMENT_AUTH_SECRET),
  DATABASE_URL: z
    .string()
    .min(1)
    .default("postgresql://portfolytics:portfolytics@localhost:5442/portfolytics?schema=public"),
  /** Bearer secret for `GET /api/cron/market-data`; without it the route refuses every call. */
  CRON_SECRET: optionalString(z.string().min(16)),

  // Market data. Outbound fetches happen only when MARKET_DATA_ENABLED is exactly "true".
  MARKET_DATA_ENABLED: flag("true"),
  MARKET_DATA_ALLOW_NETWORK_IN_TESTS: flag("true"),
  YAHOO_CHART_BASE_URL: withDefault(zUrlString(), "https://query1.finance.yahoo.com"),
  YAHOO_USER_AGENT: withDefault(z.string().min(1), DEFAULT_YAHOO_USER_AGENT),
  FRANKFURTER_BASE_URL: withDefault(zUrlString(), "https://api.frankfurter.dev"),
  OPENFIGI_BASE_URL: withDefault(zUrlString(), "https://api.openfigi.com"),
  /** Optional; sent only as a request header, never logged or stored. */
  OPENFIGI_API_KEY: optionalString(z.string().min(1)),
  /**
   * The least time between the starts of two requests to one price provider in one process (the
   * requests also go one at a time). 250 ms by default (WP30): twelve unpaced chart requests in a
   * row all answered from the development host, about 0.08 s each; the provider publishes no limit.
   */
  MARKET_DATA_MIN_INTERVAL_MS: withDefault(z.coerce.number().pipe(zInteger().min(0)), 250),
  /**
   * Model-suggested listings (WP29) are on only when this is set and MARKET_DATA_ENABLED is
   * "true". Sent only as the request's authorization header to Anthropic's Messages API; never
   * logged or stored.
   */
  ANTHROPIC_API_KEY: optionalString(z.string().min(1)),

  /** Development and component tests only: "1" serves synthetic demo data. Refused in production. */
  ANALYTICS_DEMO_DATA: flag("1")
});

export type EnvSource = Readonly<Record<string, string | undefined>>;

const present = (value: string | undefined): string | null => (value === undefined || value.trim() === "" ? null : value);

function hostOf(connectionString: string): string | null {
  try {
    const [first, ...rest] = new URL(connectionString).hostname.toLowerCase().split(".");
    return [first.replace(/-pooler$/, ""), ...rest].join(".");
  } catch {
    return null;
  }
}

/**
 * Why a production process must not start with this environment: one line per problem, naming
 * the variable and never its value. Empty when everything required is present.
 */
export function productionEnvironmentProblems(source: EnvSource): string[] {
  const problems: string[] = [];
  const authSecret = present(source.AUTH_SECRET);
  if (!authSecret) problems.push("AUTH_SECRET is not set.");
  else if (PLACEHOLDER_SECRETS.has(authSecret)) problems.push("AUTH_SECRET is a published default or placeholder.");
  else if (authSecret.length < 32) problems.push("AUTH_SECRET is shorter than 32 characters.");

  const cronSecret = present(source.CRON_SECRET);
  if (!cronSecret) problems.push("CRON_SECRET is not set.");
  else if (PLACEHOLDER_SECRETS.has(cronSecret)) problems.push("CRON_SECRET is a published placeholder.");
  else if (cronSecret.length < 16) problems.push("CRON_SECRET is shorter than 16 characters.");
  else if (authSecret && cronSecret === authSecret) problems.push("CRON_SECRET is the same as AUTH_SECRET.");

  const databaseUrl = present(source.DATABASE_URL);
  if (!databaseUrl) problems.push("DATABASE_URL is not set.");
  else if (!hostOf(databaseUrl)) problems.push("DATABASE_URL is not a readable connection string.");

  const appUrl = present(source.APP_URL);
  if (!appUrl) problems.push("APP_URL is not set.");
  else {
    try {
      const url = new URL(appUrl);
      const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
      if (url.protocol !== "https:" && !(local && url.protocol === "http:")) problems.push("APP_URL must be an https:// URL (http:// only for localhost).");
    } catch {
      problems.push("APP_URL is not a URL.");
    }
  }

  if (source.ANALYTICS_DEMO_DATA === "1") problems.push("ANALYTICS_DEMO_DATA serves synthetic figures and is refused in production.");

  // A preview (or any non-production) deployment must never reach the production database.
  const vercelEnv = present(source.VERCEL_ENV);
  const productionHost = present(source.PRODUCTION_DATABASE_HOST);
  if (vercelEnv && vercelEnv !== "production" && productionHost && databaseUrl) {
    const [first, ...rest] = productionHost.trim().toLowerCase().replace(/\.$/, "").split(".");
    if (hostOf(databaseUrl) === [first.replace(/-pooler$/, ""), ...rest].join(".")) {
      problems.push("DATABASE_URL of this non-production deployment is the production database.");
    }
  }
  return problems;
}

/** Whether this process is a production server that must pass `productionEnvironmentProblems` (not `next build`). */
export function mustCheckProductionEnvironment(source: EnvSource = process.env): boolean {
  return source.NODE_ENV === "production" && source.NEXT_PHASE !== "phase-production-build";
}

/** Throws, naming the variables, when a production server's environment is unusable. */
export function assertProductionEnvironment(source: EnvSource = process.env): void {
  if (!mustCheckProductionEnvironment(source)) return;
  const problems = productionEnvironmentProblems(source);
  if (problems.length > 0) throw new Error(`Refusing to start: ${problems.join(" ")} See docs/DEPLOYMENT.md "Environment variables".`);
}

assertProductionEnvironment();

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
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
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

/** The market-data settings `createDefaultMarketDataProviders(env)` consumes. */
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
