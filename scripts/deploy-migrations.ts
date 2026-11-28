/**
 * Applies migrations during a Vercel build, only when it is safe (docs/DEPLOYMENT.md
 * "Migrations on deploy"; the rule is `decideMigration` in `src/lib/deploy/migration-gate.ts`).
 *
 *   npx tsx scripts/deploy-migrations.ts check   # before `next build`: decide, touch nothing
 *   npx tsx scripts/deploy-migrations.ts apply   # after `next build`: run `prisma migrate deploy`
 *
 * `npm run vercel-build` runs `check`, the build, then `apply`, so a refusal fails the build
 * before anything is built and a migration runs only once the application has built. A refusal
 * or a failed migration exits non-zero, which fails the Vercel build: no deployment is created
 * and the current one keeps serving.
 *
 * Prisma's output is passed through with every connection string and database host replaced by
 * a placeholder, so the build log carries none of them. Outside Vercel it does nothing.
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import { decideMigration, redactConnectionDetails } from "@/lib/deploy/migration-gate";

const USAGE = "Usage: deploy-migrations.ts check|apply";

function runPrismaMigrateDeploy(targetUrl: string): Promise<number> {
  const require = createRequire(import.meta.url);
  const prismaCli = path.join(path.dirname(require.resolve("prisma/package.json")), "build", "index.js");
  const env = {
    ...process.env,
    DIRECT_DATABASE_URL: targetUrl,
    // The schema names DATABASE_URL as its url; migrate itself uses directUrl.
    DATABASE_URL: process.env.DATABASE_URL || targetUrl,
    CHECKPOINT_DISABLE: "1"
  };
  const secrets = [targetUrl, process.env.DATABASE_URL, process.env.DIRECT_DATABASE_URL, process.env.DATABASE_URL_UNPOOLED];
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [prismaCli, "migrate", "deploy"], { env, stdio: ["ignore", "pipe", "pipe"] });
    // Line by line, so a host is never split across two chunks and printed half-redacted.
    const relay = (out: NodeJS.WriteStream) => {
      let pending = "";
      return {
        data: (chunk: Buffer) => {
          const lines = (pending + chunk.toString("utf8")).split("\n");
          pending = lines.pop() ?? "";
          for (const line of lines) out.write(`${redactConnectionDetails(line, secrets)}\n`);
        },
        end: () => {
          if (pending) out.write(`${redactConnectionDetails(pending, secrets)}\n`);
          pending = "";
        }
      };
    };
    const stdout = relay(process.stdout);
    const stderr = relay(process.stderr);
    child.stdout.on("data", stdout.data);
    child.stderr.on("data", stderr.data);
    child.on("error", () => resolve(1));
    child.on("close", (code) => {
      stdout.end();
      stderr.end();
      resolve(code ?? 1);
    });
  });
}

async function main(): Promise<number> {
  const mode = process.argv[2];
  if (mode !== "check" && mode !== "apply") {
    console.error(USAGE);
    return 2;
  }
  const decision = decideMigration(process.env);
  if (decision.action === "refuse") {
    console.error(`deploy-migrations: refusing. ${decision.reason}`);
    return 1;
  }
  if (decision.action === "skip") {
    console.log(`deploy-migrations: skipping. ${decision.reason}`);
    return 0;
  }
  if (mode === "check") {
    console.log(`deploy-migrations: ${decision.reason} (after the build, from ${decision.targetVariable})`);
    return 0;
  }
  console.log(`deploy-migrations: ${decision.reason} (from ${decision.targetVariable})`);
  const code = await runPrismaMigrateDeploy(process.env[decision.targetVariable] as string);
  if (code !== 0) {
    console.error(
      "deploy-migrations: `prisma migrate deploy` failed, so this build fails and no deployment is created; the current deployment keeps serving. " +
        "See docs/DEPLOYMENT.md \"When a migration fails\" before deploying again."
    );
  }
  return code;
}

main().then(
  (code) => process.exit(code),
  () => {
    console.error("deploy-migrations: failed unexpectedly.");
    process.exit(1);
  }
);
