/**
 * Delete an account that holds nothing, for example the one left behind after its only
 * import batch was rolled back and its rows were re-imported into another account.
 *
 *   npx tsx scripts/delete-empty-account.ts --user <email> --account <durable key> [--commit]
 *
 * Without --commit it only reports what the account holds. It refuses an account that has
 * transactions, broker snapshots, reconciliation results that compare against a broker
 * snapshot: those are ledger truth or evidence and are never removed
 * here. The rows that go with the account are derived: its valuation days, and the
 * reconciliation results that only say no broker snapshot existed. The valuation is rebuilt
 * afterwards.
 *
 * Run on the host with DATABASE_URL and DIRECT_DATABASE_URL pointing at localhost.
 */
import { prisma } from "@/lib/prisma";
import { rebuildAfterLedgerChange } from "@/lib/valuation/jobs";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

async function main() {
  const email = arg("user");
  const durableKey = arg("account");
  if (!email || !durableKey) {
    throw new Error("Usage: delete-empty-account.ts --user <email> --account <durable key> [--commit]");
  }

  const user = await prisma.user.findUnique({ where: { email }, select: { id: true } });
  if (!user) throw new Error(`No user with email ${email}`);

  const account = await prisma.account.findUnique({
    where: { userId_durableKey: { userId: user.id, durableKey } },
    include: {
      _count: {
        select: { transactions: true, brokerSnapshotSets: true, reconciliationItems: true, portfolioDays: true, positionDays: true }
      }
    }
  });
  if (!account) throw new Error(`No account ${durableKey} for this user`);

  const counts = account._count;
  // A reconciliation result with a snapshot set compared the ledger against broker evidence.
  const evidencedItems = await prisma.reconciliationItem.count({
    where: { accountId: account.id, brokerSnapshotSetId: { not: null } }
  });
  console.log(
    `Account ${account.durableKey} "${account.name}" ${account.accountType} (${account.id}): ` +
      `${counts.transactions} transactions, ${counts.brokerSnapshotSets} broker snapshots, ` +
      `${evidencedItems} reconciliation results against broker evidence; derived rows that would go ` +
      `with it: ${counts.reconciliationItems - evidencedItems} reconciliation results without broker ` +
      `evidence, ${counts.portfolioDays + counts.positionDays} valuation rows`
  );

  const blockers: string[] = [];
  if (counts.transactions) blockers.push(`${counts.transactions} transactions`);
  if (counts.brokerSnapshotSets) blockers.push(`${counts.brokerSnapshotSets} broker snapshots`);
  if (evidencedItems) blockers.push(`${evidencedItems} reconciliation results against broker evidence`);
  if (blockers.length) throw new Error(`Refusing to delete: the account still has ${blockers.join(", ")}`);

  if (!process.argv.includes("--commit")) {
    console.log("Check only. Re-run with --commit to delete.");
    return;
  }

  // The emptiness check is repeated inside the delete so a row that lands in between blocks it.
  const deleted = await prisma.account.deleteMany({
    where: {
      id: account.id,
      userId: user.id,
      transactions: { none: {} },
      brokerSnapshotSets: { none: {} },
      reconciliationItems: { none: { brokerSnapshotSetId: { not: null } } }
    }
  });
  if (deleted.count !== 1) throw new Error("The account changed while it was being deleted; nothing was removed");
  console.log(`Deleted account ${account.durableKey}.`);
  const { valuation } = await rebuildAfterLedgerChange(prisma, user.id, { backfill: false });
  console.log(`Valuation rebuild: ${valuation.status}${"runId" in valuation && valuation.runId ? ` (run ${valuation.runId})` : ""}`);
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
