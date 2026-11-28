/**
 * Creates a user with the full key ceremony, regardless of SIGNUP_MODE. Use it for the first
 * (admin) account, and whenever sign-up is closed.
 *
 *   npx tsx scripts/bootstrap-user.ts --email <email> [--role ADMIN|USER] [--base-currency GBP]
 *
 * The password comes from PORTFOLYTICS_PASSWORD or is prompted for twice without echo; it is
 * never printed or logged. The recovery code is printed once, here, and stored nowhere: the
 * database keeps only the data key wrapped under it. Role defaults to ADMIN.
 *
 * Run with DATABASE_URL pointing at the database to use.
 */
import { prisma } from "@/lib/prisma";
import { createUserWithKeys } from "@/lib/security/accounts";
import { promptHidden } from "@/lib/vault/context";

const USAGE = "Usage: bootstrap-user.ts --email <email> [--role ADMIN|USER] [--base-currency GBP]";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

async function readPassword(): Promise<string> {
  const fromEnv = process.env.PORTFOLYTICS_PASSWORD;
  if (fromEnv) return fromEnv;
  const first = await promptHidden("New password: ");
  const second = await promptHidden("Repeat the password: ");
  if (first !== second) throw new Error("The passwords do not match.");
  return first;
}

async function main() {
  const email = arg("email");
  const role = (arg("role") ?? "ADMIN").toUpperCase();
  const baseCurrency = (arg("base-currency") ?? "GBP").toUpperCase();
  if (!email || email.startsWith("--")) throw new Error(USAGE);
  if (role !== "ADMIN" && role !== "USER") throw new Error(USAGE);
  if (!/^[A-Z]{3}$/.test(baseCurrency)) throw new Error("--base-currency must be a three-letter currency code.");

  const outcome = await createUserWithKeys(prisma, { email, password: await readPassword(), role, baseCurrency });
  switch (outcome.kind) {
    case "invalid_email":
      throw new Error("That email address does not look valid.");
    case "weak_password":
      throw new Error(`Password refused: ${outcome.message}`);
    case "email_taken":
      throw new Error("A user with that email already exists.");
    case "busy":
      throw new Error("Another password derivation is running; try again.");
    case "ok":
      outcome.dataKey.fill(0);
      console.log(`Created ${outcome.user.role} user ${outcome.user.email} (id ${outcome.user.id}).`);
      console.log("");
      console.log("Recovery code (shown once; store it somewhere safe, apart from the password):");
      console.log("");
      console.log(`    ${outcome.recoveryCode}`);
      console.log("");
      console.log("Your data is encrypted with your key; we cannot read it while you are signed out.");
      console.log("If you lose both the password and this recovery code, the data cannot be recovered.");
  }
}

main()
  .then(() => prisma.$disconnect())
  .catch(async (error: unknown) => {
    // Messages above are fixed strings; anything else is reported by class only.
    console.error(error instanceof Error && error.constructor === Error ? error.message : `Failed: ${error instanceof Error ? error.name : "error"}`);
    await prisma.$disconnect();
    process.exit(1);
  });
