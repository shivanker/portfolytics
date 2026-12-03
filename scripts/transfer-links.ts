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
 * `list` prints the recorded links (applied, or why not) and the number of dismissed pairs.
 * `suggest` prints every suggested pair; with --commit it links the preferred ones (one per row).
 * `link`, `unlink`, and `dismiss` check the decision and print what it would do; with --commit
 * they record it. Every recorded change is followed by a valuation rebuild.
 *
 * Run on the host with DATABASE_URL and DIRECT_DATABASE_URL pointing at localhost. Unlocks the
 * user's vault with their password (PORTFOLYTICS_PASSWORD or a prompt) or `--recovery-code`.
 */
import { TRANSFER_PROBLEM_TEXT, recordTransferDecisions, transferPairProblem, type TransferDecisionRequest } from "@/lib/ledger/transfer-links";
import { loadTransferSection, type TransferLinkView, type TransferSuggestionView } from "@/lib/ledger/transfer-section";
import { loadTransactions } from "@/lib/ledger/loader";
import { prisma } from "@/lib/prisma";
import { rebuildAfterLedgerChange } from "@/lib/valuation/jobs";
import { SCRIPT_UNLOCK_USAGE, unlockScriptVault, type VaultContext } from "@/lib/vault/context";
import { listAccounts } from "@/lib/vault/repos/accounts";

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
  if (!value) throw new Error(`--${name} is required\n${USAGE}`);
  return value;
}

const leg = (row: TransferSuggestionView | TransferLinkView) => `${row.out.date} ${row.out.account} -> ${row.in.date} ${row.in.account}  ${row.amount} ${row.currency}`;

async function section(vault: VaultContext) {
  const accounts = await listAccounts(prisma, vault);
  return loadTransferSection(prisma, vault, await loadTransactions(prisma, vault), new Map(accounts.map((a) => [a.id, a.name])));
}

async function record(vault: VaultContext, request: TransferDecisionRequest) {
  const outcome = await recordTransferDecisions(prisma, vault, request);
  console.log(`Recorded: linked=${outcome.linked} dismissed=${outcome.dismissed} unlinked=${outcome.unlinked}`);
  const { valuation } = await rebuildAfterLedgerChange(prisma, vault, { backfill: false });
  console.log(`Valuation rebuild: ${valuation.status}${"runId" in valuation && valuation.runId ? ` (run ${valuation.runId})` : ""}`);
}

/** Checks a pair against the ledger as recording it would, without writing. */
async function checkPair(vault: VaultContext, outId: string, inId: string) {
  const ledger = await loadTransactions(prisma, vault);
  const out = ledger.find((tx) => tx.id === outId);
  const arrived = ledger.find((tx) => tx.id === inId);
  if (!out || !arrived) throw new Error("A row of this pair was not found for this user");
  const problem = transferPairProblem(out, arrived);
  if (problem) throw new Error(`These rows are not one transfer: ${TRANSFER_PROBLEM_TEXT[problem]}`);
  const accounts = new Map((await listAccounts(prisma, vault)).map((a) => [a.id, a.name]));
  console.log(`Pair: ${out.tradeDate.toISOString().slice(0, 10)} ${accounts.get(out.accountId)} -> ${arrived.tradeDate.toISOString().slice(0, 10)} ${accounts.get(arrived.accountId)}  ${arrived.amount.toFixed()} ${arrived.currency}`);
}

async function main() {
  const command = process.argv[2] as Command;
  if (!COMMANDS.includes(command)) throw new Error(USAGE);
  const commit = process.argv.includes("--commit");
  const { context: vault } = await unlockScriptVault({ prisma });

  switch (command) {
    case "list": {
      const s = await section(vault);
      console.log(`Recorded transfers: ${s.linkCount} (${s.notApplied} not applied); dismissed pairs: ${s.dismissed}; to review: ${s.toReview}`);
      for (const link of s.links) console.log(`  ${link.id}  ${leg(link)}  ${link.problem ? `NOT APPLIED: ${link.problem}` : "applied"}`);
      return;
    }
    case "suggest": {
      const s = await section(vault);
      console.log(`Suggested pairs: ${s.suggestionCount} (${s.toReview} preferred, one per row)`);
      for (const x of s.suggestions) console.log(`  ${x.preferred ? "*" : " "} --out ${x.outTransactionId} --in ${x.inTransactionId}  ${leg(x)}  ${x.daysApart}d${x.alternatives ? `  (${x.alternatives} other matches)` : ""}`);
      const approve = s.suggestions.filter((x) => x.preferred).map((x) => ({ outTransactionId: x.outTransactionId, inTransactionId: x.inTransactionId }));
      if (!commit) {
        console.log("Check only. Re-run with --commit to link the preferred pairs (*).");
        return;
      }
      if (approve.length === 0) return;
      for (let i = 0; i < approve.length; i += 100) await record(vault, { approve: approve.slice(i, i + 100), dismiss: [], unlink: [] });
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
      const link = (await section(vault)).links.find((l) => l.id === id);
      if (!link) throw new Error("No recorded transfer with this id for this user");
      console.log(`Link: ${leg(link)}`);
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
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
