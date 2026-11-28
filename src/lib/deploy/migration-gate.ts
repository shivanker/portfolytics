/**
 * Whether a build may apply migrations, and to which database (docs/DEPLOYMENT.md "Migrations
 * on deploy"). `scripts/deploy-migrations.ts` runs it twice in the Vercel build: `check` before
 * `next build` (fail fast, touch nothing) and `apply` after it (migrate only once the
 * application built).
 *
 * The rule is that a build migrates only a database it can identify, and a preview build never
 * migrates or deploys against the production database:
 *
 * - Outside Vercel (`VERCEL` unset) nothing is migrated; run `npx prisma migrate deploy`.
 * - The migration target is `DIRECT_DATABASE_URL`, else `DATABASE_URL_UNPOOLED` (the name the
 *   Neon integration gives the direct connection, also per preview branch). It must not be a
 *   pooled host: `prisma migrate deploy` takes a session-level advisory lock, which a
 *   transaction-mode pooler does not keep.
 * - `PRODUCTION_DATABASE_HOST` names the production database's host (the direct one; a
 *   `-pooler` suffix on the first label is ignored on either side). Without it no build can
 *   tell production from anything else, so a build that has a database refuses.
 * - Production builds migrate the target only when it and `DATABASE_URL` are the production
 *   host; a production build without a target fails.
 * - Every other build (preview, development, custom environments) fails when `DATABASE_URL` or
 *   the target is the production host, migrates the target when it is another database (a Neon
 *   preview branch), and skips migrating when it has no database at all.
 *
 * Pure: reads only the environment object it is given, and its messages never contain a
 * connection string, user, password, or host.
 */

export type GateEnv = Readonly<Record<string, string | undefined>>;

export type GateDecision =
  | { action: "skip"; reason: string }
  | { action: "migrate"; reason: string; targetVariable: "DIRECT_DATABASE_URL" | "DATABASE_URL_UNPOOLED" }
  | { action: "refuse"; reason: string };

function present(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/** A connection string's host, lower-cased, with a Neon `-pooler` suffix removed from its first label; null when unreadable. */
export function databaseHost(connectionString: string): string | null {
  try {
    const url = new URL(connectionString);
    if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") return null;
    return normaliseHost(url.hostname);
  } catch {
    return null;
  }
}

export function normaliseHost(host: string): string | null {
  const lower = host.trim().toLowerCase().replace(/\.$/, "");
  if (!lower) return null;
  const [first, ...rest] = lower.split(".");
  return [first.replace(/-pooler$/, ""), ...rest].join(".");
}

/** Whether a connection string names a pooled host (Neon's `-pooler` endpoints). */
export function isPooledHost(connectionString: string): boolean {
  try {
    return new URL(connectionString).hostname.toLowerCase().split(".")[0].endsWith("-pooler");
  } catch {
    return false;
  }
}

export function decideMigration(env: GateEnv): GateDecision {
  if (present(env.VERCEL) !== "1") {
    return { action: "skip", reason: "Not a Vercel build: migrations are not applied by `npm run build` (run `npx prisma migrate deploy` against the database you mean)." };
  }
  const vercelEnv = present(env.VERCEL_ENV) ?? "unknown";
  const production = vercelEnv === "production";
  const direct = present(env.DIRECT_DATABASE_URL);
  const unpooled = present(env.DATABASE_URL_UNPOOLED);
  const targetVariable = direct ? "DIRECT_DATABASE_URL" : unpooled ? "DATABASE_URL_UNPOOLED" : null;
  const target = direct ?? unpooled;
  const pooled = present(env.DATABASE_URL);

  if (!production && !target && !pooled) {
    return { action: "skip", reason: `A ${vercelEnv} build with no database: nothing to migrate, and this deployment reaches no database.` };
  }
  if (production && !target) {
    return { action: "refuse", reason: "A production build needs the direct connection to migrate: set DIRECT_DATABASE_URL (or connect the Neon integration, which sets DATABASE_URL_UNPOOLED)." };
  }

  const productionHostSetting = present(env.PRODUCTION_DATABASE_HOST);
  const productionHost = productionHostSetting ? normaliseHost(productionHostSetting) : null;
  if (!productionHost) {
    return {
      action: "refuse",
      reason: "PRODUCTION_DATABASE_HOST is not set, so this build cannot tell the production database from any other. Set it (the production database's direct host) for Production and Preview."
    };
  }

  const hosts: Array<[name: string, value: string | null]> = [
    ["DATABASE_URL", pooled],
    [targetVariable ?? "the migration target", target]
  ];
  for (const [name, value] of hosts) {
    if (value === null) continue;
    if (databaseHost(value) === null) return { action: "refuse", reason: `${name} is not a readable postgresql:// connection string.` };
  }
  const isProductionHost = (value: string | null) => value !== null && databaseHost(value) === productionHost;

  if (production) {
    if (!isProductionHost(target)) return { action: "refuse", reason: `${targetVariable} is not the host PRODUCTION_DATABASE_HOST names: refusing to migrate a database this build cannot identify as production.` };
    if (pooled && !isProductionHost(pooled)) return { action: "refuse", reason: "DATABASE_URL and the migration target are different databases: refusing to deploy an application that would read a database other than the one migrated." };
    if (isPooledHost(target as string)) return { action: "refuse", reason: `${targetVariable} is a pooled connection; migrations need the direct one (the host without -pooler).` };
    return { action: "migrate", reason: "Production build: migrating the production database over its direct connection.", targetVariable: targetVariable as "DIRECT_DATABASE_URL" | "DATABASE_URL_UNPOOLED" };
  }

  for (const [name, value] of hosts) {
    if (isProductionHost(value)) {
      return { action: "refuse", reason: `This ${vercelEnv} build's ${name} is the production database. Preview deployments must use their own database (a Neon preview branch) or none.` };
    }
  }
  if (!target || !targetVariable) {
    return { action: "refuse", reason: `This ${vercelEnv} build has DATABASE_URL but no direct connection to migrate it with: set DATABASE_URL_UNPOOLED or DIRECT_DATABASE_URL for this environment, or remove DATABASE_URL.` };
  }
  if (isPooledHost(target)) return { action: "refuse", reason: `${targetVariable} is a pooled connection; migrations need the direct one (the host without -pooler).` };
  if (pooled && databaseHost(pooled) !== databaseHost(target)) {
    return { action: "refuse", reason: "DATABASE_URL and the migration target are different databases: refusing to deploy an application that would read a database other than the one migrated." };
  }
  return { action: "migrate", reason: `A ${vercelEnv} build with its own database: migrating it.`, targetVariable };
}

/**
 * Text with every connection string replaced by a placeholder, and the hosts (pooled and direct
 * forms), users, and passwords of the given connection strings removed, for passing a tool's
 * output to a build log.
 */
export function redactConnectionDetails(text: string, connectionStrings: ReadonlyArray<string | undefined>): string {
  let out = text.replace(/postgres(?:ql)?:\/\/[^\s"'`]+/gi, "[connection string]");
  for (const value of connectionStrings) {
    if (!value) continue;
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      continue;
    }
    const [first, ...rest] = url.hostname.split(".");
    const direct = [first.replace(/-pooler$/, ""), ...rest].join(".");
    const pooledForm = [`${first.replace(/-pooler$/, "")}-pooler`, ...rest].join(".");
    const parts = [direct, pooledForm, decodeURIComponent(url.password), decodeURIComponent(url.username)];
    for (const part of parts.filter((p) => p.length >= 4).sort((a, b) => b.length - a.length)) out = out.split(part).join("[redacted]");
  }
  return out;
}
