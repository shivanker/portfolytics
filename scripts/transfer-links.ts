/**
 * Transfers between a user's own accounts, from the host (docs/ARCHITECTURE.md "Transfers
 * Between The User's Own Accounts"). The same decisions the Reconciliation page records.
 *
 *   npx tsx scripts/transfer-links.ts list    --user <email>
 *   npx tsx scripts/transfer-links.ts suggest --user <email> [--commit]
 *   npx tsx scripts/transfer-links.ts link    --user <email> --out <transactionId> --in <transactionId> [--commit]
 *   npx tsx scripts/transfer-links.ts unlink  --user <email> --id <linkId> [--commit]
 *   npx tsx scripts/transfer-links.ts dismiss --user <email> --out <transactionId> --in <transactionId> [--commit]
 *
 * `list` prints every recorded link (applied, waiting for the valuation, or why not) and the
 * number of dismissed pairs. `suggest` prints the first suggested pairs and the whole counts;
 * with --commit it links every preferred pair (one per row), however many, a hundred per
 * request, then rebuilds once. `link`, `unlink`, and `dismiss` check the decision and print what
 * it would do; with --commit they record it. Every recorded change is followed by a valuation
 * rebuild.
 *
 * An expected failure (a usage mistake, a failed unlock, a decision the library refuses) prints
 * its fixed message; anything else prints only its class, code, and location
 * (`operatorErrorText`), never its message, which could carry a value.
 *
 * Run on the host with DATABASE_URL and DIRECT_DATABASE_URL pointing at localhost. Unlocks the
 * user's vault with their password (PORTFOLYTICS_PASSWORD or a prompt) or `--recovery-code`.
 */
import { loadTransactions, loadTransferDecisions } from "@/lib/ledger/loader";
import {
  cashRowsOf,
  linkPreferredTransfers,
  recordTransferDecisions,
  TRANSFER_PROBLEM_TEXT,
  transferPairProblem,
  type TransferDecisionOutcome,
  type TransferDecisionRequest
} from "@/lib/ledger/transfer-links";
import { loadTransferSection, TRANSFER_SECTION_MAX_ROWS, type TransferLeg, type TransferLinkView, type TransferSuggestionView } from "@/lib/ledger/transfer-section";
import { prisma } from "@/lib/prisma";
import { operatorErrorText, UsageError } from "@/lib/script-errors";
import { loadValuationSettings } from "@/lib/valuation/inputs";
import { rebuildAfterLedgerChange } from "@/lib/valuation/jobs";
import { SCRIPT_UNLOCK_USAGE, unlockScriptVault, type VaultContext } from "@/lib/vault/context";
import { listAccounts } from "@/lib/vault/repos/accounts";
import { getTransferLink } from "@/lib/vault/repos/transfer-decisions";

const COMMANDS = ["list", "suggest", "link", "unlink", "dismiss"] as const;
type Command = (typeof COMMANDS)[number];

const USAGE = `Usage: transfer-links.ts <${COMMANDS.join("|")}> --user <email> [--out <id> --in <id> | --id <linkId>] [--commit]\n${SCRIPT_UNLOCK_USAGE}`;

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  const value = index === -1 ? undefined : process.argv[index + 1];
  return value && !value.startsWith("--") ? value : undefined;
}

function required(name: string): string {
  const value = arg(name);
  if (!value) throw new UsageError(`--${name} is required\n${USAGE}`);
  return value;
}

/** A leg's settled cash, and what the row states when that differs; a row that is gone shows what it stated. */
const legAmount = (leg: TransferLeg) => {
  if (!leg.settled) return `${leg.amount} ${leg.currency}`;
  const differs = leg.settled.amount !== leg.amount || leg.settled.currency !== leg.currency;
  return `${leg.settled.amount} ${leg.settled.currency}${differs ? ` (stated ${leg.amount} ${leg.currency})` : ""}`;
};
const amountOf = (row: TransferSuggestionView | TransferLinkView) =>
  row.amount !== null && row.currency !== null ? `${row.amount} ${row.currency}` : `${legAmount(row.out)} out, ${legAmount(row.in)} in`;
const leg = (row: TransferSuggestionView | TransferLinkView) => `${row.out.date} ${row.out.account} -> ${row.in.date} ${row.in.account}  ${amountOf(row)}`;

const STATUS_TEXT = { APPLIED: "applied", PENDING: "recorded, valuation pending", UNAVAILABLE: "recorded, valuation unavailable" } as const;

async function accountNames(vault: VaultContext) {
  return new Map((await listAccounts(prisma, vault)).map((a) => [a.id, a.name]));
}

async function section(vault: VaultContext, limits: { linkLimit: number; suggestionLimit: number }) {
  return loadTransferSection(prisma, vault, await loadTransactions(prisma, vault), await listAccounts(prisma, vault), limits);
}

/** The ledger's rows as transfer review reads them: each settled with its account. */
async function cashRows(vault: VaultContext) {
  const [{ timeZone }, ledger, accounts] = await Promise.all([loadValuationSettings(prisma, vault.userId), loadTransactions(prisma, vault), listAccounts(prisma, vault)]);
  return cashRowsOf(ledger, timeZone, new Map(accounts.map((a) => [a.id, a])));
}

/** Records one request, then rebuilds the valuation. */
async function record(vault: VaultContext, request: TransferDecisionRequest) {
  await rebuilt(vault, await recordTransferDecisions(prisma, vault, request));
}

/** Prints what was recorded, then rebuilds the valuation once. */
async function rebuilt(vault: VaultContext, outcome: TransferDecisionOutcome) {
  console.log(`Recorded: linked=${outcome.linked} dismissed=${outcome.dismissed} unlinked=${outcome.unlinked} dismissals replaced=${outcome.undismissed}`);
  const { valuation } = await rebuildAfterLedgerChange(prisma, vault, { backfill: false });
  console.log(`Valuation rebuild: ${valuation.status}${"runId" in valuation && valuation.runId ? ` (run ${valuation.runId})` : ""}`);
}

/** Checks a pair against the ledger as recording it would, without writing. */
async function checkPair(vault: VaultContext, outId: string, inId: string) {
  const rows = await cashRows(vault);
  const out = rows.find((tx) => tx.id === outId);
  const arrived = rows.find((tx) => tx.id === inId);
  if (!out || !arrived) throw new UsageError("A row of this pair was not found for this user");
  const problem = transferPairProblem(out, arrived);
  if (problem) throw new UsageError(`These rows are not one transfer: ${TRANSFER_PROBLEM_TEXT[problem]}`);
  const accounts = await accountNames(vault);
  console.log(`Pair: ${out.date} ${accounts.get(out.accountId)} -> ${arrived.date} ${accounts.get(arrived.accountId)}  ${arrived.settled.amount.toFixed()} ${arrived.settled.currency}`);
}

async function main() {
  const command = process.argv[2] as Command;
  if (!COMMANDS.includes(command)) throw new UsageError(USAGE);
  const commit = process.argv.includes("--commit");
  const { context: vault } = await unlockScriptVault({ prisma });

  switch (command) {
    case "list": {
      // Every link, however many; no suggestion is listed (their counts are still whole).
      const s = await section(vault, { linkLimit: Number.POSITIVE_INFINITY, suggestionLimit: 0 });
      console.log(`Recorded transfers: ${s.linkCount} (${s.notApplied} not applied, ${s.pending} not in the figures yet); dismissed pairs: ${s.dismissed}; to review: ${s.toReview}`);
      for (const link of s.links) console.log(`  ${link.id}  ${leg(link)}  ${link.status === "NOT_APPLIED" ? `NOT APPLIED: ${link.problem}` : STATUS_TEXT[link.status]}`);
      return;
    }
    case "suggest": {
      const s = await section(vault, { linkLimit: 0, suggestionLimit: TRANSFER_SECTION_MAX_ROWS });
      console.log(`Suggested pairs: ${s.suggestionCount} (${s.toReview} preferred, one per row)${s.suggestionCount > s.suggestions.length ? `; the first ${s.suggestions.length} follow` : ""}`);
      for (const x of s.suggestions) console.log(`  ${x.preferred ? "*" : " "} --out ${x.outTransactionId} --in ${x.inTransactionId}  ${leg(x)}  ${x.daysApart}d${x.alternatives ? `  (${x.alternatives} other matches)` : ""}`);
      if (!commit) {
        console.log(`Check only. Re-run with --commit to link all ${s.toReview} preferred pairs (*).`);
        return;
      }
      // Every preferred pair, not only those listed.
      const outcome = await linkPreferredTransfers(prisma, vault, await cashRows(vault), await loadTransferDecisions(prisma, vault));
      await rebuilt(vault, outcome);
      return;
    }
    case "link":
    case "dismiss": {
      const pair = { outTransactionId: required("out"), inTransactionId: required("in") };
      await checkPair(vault, pair.outTransactionId, pair.inTransactionId);
      if (!commit) {
        console.log(`Check only. Re-run with --commit to ${command === "link" ? "link this pair" : "mark this pair as not a transfer"}.`);
        return;
      }
      await record(vault, command === "link" ? { approve: [pair], dismiss: [], unlink: [] } : { approve: [], dismiss: [pair], unlink: [] });
      return;
    }
    case "unlink": {
      const id = required("id");
      // Looked up by id for this user, whatever the number of links.
      const link = await getTransferLink(prisma, vault, id);
      if (!link) throw new UsageError("No recorded transfer with this id for this user");
      const accounts = await accountNames(vault);
      const name = (accountId: string) => accounts.get(accountId) ?? "Unknown account";
      console.log(
        `Link: ${link.out.tradeDate.toISOString().slice(0, 10)} ${name(link.out.accountId)} -> ${link.in.tradeDate.toISOString().slice(0, 10)} ${name(link.in.accountId)}  ${link.in.amount.abs().toFixed()} ${link.in.currency}`
      );
      if (!commit) {
        console.log("Check only. Re-run with --commit to unlink it.");
        return;
      }
      await record(vault, { approve: [], dismiss: [], unlink: [id] });
      return;
    }
  }
}

main()
  .catch((error: unknown) => {
    console.error(operatorErrorText(error));
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
