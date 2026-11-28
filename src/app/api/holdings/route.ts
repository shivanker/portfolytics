import { jsonError, noStoreJson } from "@/lib/api/response";
import { getLedgerHoldings } from "@/lib/ledger/holdings";
import { prisma } from "@/lib/prisma";
import { requireApiVault } from "@/lib/security/auth";

export async function GET() {
  try {
    const vault = await requireApiVault();
    const holdings = await getLedgerHoldings(prisma, vault);
    return noStoreJson({
      holdings: holdings.holdings.map((holding) => ({
        ...holding,
        quantity: holding.quantity.toString(),
        bookCost: holding.bookCost.toString(),
        averageCost: holding.averageCost.toString()
      })),
      cash: holdings.cash.map((balance) => ({
        ...balance,
        balance: balance.balance.toString()
      }))
    });
  } catch (error) {
    return jsonError(error);
  }
}
