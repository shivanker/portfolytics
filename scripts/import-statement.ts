/**
 * Import statement files through the same flow the Imports page uses: the format registry
 * (Trading 212 history exports, Interactive Brokers activity statements, the generic CSV), the
 * file's own self-check, raw-first storage, and a staged batch.
 *
 *   npx tsx scripts/import-statement.ts --user <email> --file <statement> [--file <next> ...]
 *     [--format <format id>]
 *     [--account-id <id> | --institution <slug> --account-name <name> --currency <CUR>
 *                          [--account-type <TYPE>] [--account-number <number>]]
 *     [--identified-account-type <TYPE>] [--time-zone <IANA zone>]
 *     [--commit [--accept-self-check-failure] [--no-backfill]] [--show-figures]
 *
 * The account options name the account for a file that does not name its own (a Trading 212
 * export, a generic CSV); `--identified-account-type` is the wrapper label for a new account a
 * file names itself (an Interactive Brokers statement). Files are taken in the order given;
 * give statements oldest first. A new account is created by the first file committed, and the
 * files after it go into that account. On a later run name that account with --account-id:
 * asking for a new account again would make a second one.
 *
 * Without --commit this is a check: each file is staged, its preview is printed, and the staged
 * batch and its upload are discarded again; it exits non-zero when a file could not be read or
 * could not be committed as it is (conflicting or invalid rows, or a failed self-check). With
 * --commit each file is committed after its preview, unless rows conflict or are invalid, or its
 * self-check failed and --accept-self-check-failure was not given. The commit classifies the rows
 * again in its own transaction and writes nothing of the file unless every row is new or an exact
 * duplicate. Each file is its own commit: this is not all-or-nothing across the files. Files are
 * committed one at a time, so a file that stops the run leaves the files before it committed (the
 * output names their batches) and the ones after it unread. The
 * valuation is rebuilt once at the end for whatever was committed, however the run ends (with a
 * market-data backfill unless --no-backfill). Re-running imports only rows the ledger lacks.
 * Undo with scripts/rollback-import-batch.ts, newest batch first.
 *
 * The output gives counts, reasons, and the kind of each warning. --show-figures also prints the
 * self-check's figures, the warnings' text, and conflicting values, which can be the account's
 * own balances: use it on your own terminal only.
 *
 * Run on the host with DATABASE_URL and DIRECT_DATABASE_URL set. Unlocks the user's vault with
 * their password (PORTFOLYTICS_PASSWORD or a prompt) or `--recovery-code`.
 */
import fs from "node:fs";
import path from "node:path";
import { AccountType } from "@prisma/client";
import { importStatementFiles } from "@/lib/import/statement-cli";
import type { AccountRequest } from "@/lib/import/statements";
import { prisma } from "@/lib/prisma";
import { operatorErrorText, UsageError } from "@/lib/script-errors";
import { SCRIPT_UNLOCK_USAGE, unlockScriptVault } from "@/lib/vault/context";

const USAGE =
  "Usage: import-statement.ts --user <email> --file <statement> [--file <next> ...] [--format <id>] " +
  "[--account-id <id> | --institution <slug> --account-name <name> --currency <CUR> [--account-type <TYPE>] [--account-number <n>]] " +
  "[--identified-account-type <TYPE>] [--time-zone <zone>] [--commit [--accept-self-check-failure] [--no-backfill]] [--show-figures]\n" +
  "With --commit each file is committed on its own, in the order given: a file that stops the run leaves the files before it committed.";

function values(name: string): string[] {
  const found: string[] = [];
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === `--${name}` && argv[i + 1] !== undefined) found.push(argv[i + 1]);
    else if (argv[i].startsWith(`--${name}=`)) found.push(argv[i].slice(name.length + 3));
  }
  return found;
}

function value(name: string): string | undefined {
  return values(name)[0];
}

function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

/** A file named on the command line; a file that cannot be read is the operator's to fix. */
function readFile(file: string): string {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    throw new UsageError(`Cannot read the file ${file}`);
  }
}

function accountType(text: string | undefined, option: string): AccountType | undefined {
  if (text === undefined) return undefined;
  const upper = text.trim().toUpperCase();
  if (!(Object.values(AccountType) as string[]).includes(upper)) {
    throw new UsageError(`--${option} must be one of ${Object.values(AccountType).join(", ")}`);
  }
  return upper as AccountType;
}

function accountRequest(): AccountRequest | null {
  const accountId = value("account-id");
  const name = value("account-name");
  if (accountId && name) throw new UsageError("Give --account-id or the new account's options, not both");
  if (accountId) return { mode: "existing", accountId };
  if (!name) return null;
  const currency = value("currency");
  if (!currency) throw new UsageError("A new account needs --currency");
  return {
    mode: "new",
    institutionSlug: value("institution"),
    name,
    currency,
    accountType: accountType(value("account-type"), "account-type"),
    accountNumber: value("account-number")
  };
}

async function main() {
  const files = values("file");
  if (!value("user") || files.length === 0) throw new UsageError(`${USAGE}\n${SCRIPT_UNLOCK_USAGE}`);
  const account = accountRequest();
  const identifiedAccountType = accountType(value("identified-account-type"), "identified-account-type");
  const contents = files.map((file) => ({ name: path.basename(file), content: readFile(file) }));

  const { context: vault } = await unlockScriptVault({ prisma });
  const result = await importStatementFiles(
    prisma,
    vault,
    contents,
    {
      commit: flag("commit"),
      acceptSelfCheckFailure: flag("accept-self-check-failure"),
      showFigures: flag("show-figures"),
      backfill: !flag("no-backfill"),
      formatId: value("format"),
      account,
      identifiedAccountType,
      timeZone: value("time-zone")
    },
    (line) => console.log(line)
  );
  process.exitCode = result.exitCode;
}

main()
  .catch((error: unknown) => {
    // A refusal or a usage mistake prints its fixed message; anything else only its class and location.
    console.error(operatorErrorText(error));
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
