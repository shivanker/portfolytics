import { jsonError, noStoreJson } from "@/lib/api/response";
import { prisma } from "@/lib/prisma";
import { loadNewestLedgerRows } from "@/lib/ledger/transaction-filter";
import { requireApiVault } from "@/lib/security/auth";

export async function GET() {
  try {
    const vault = await requireApiVault();
    return noStoreJson({ transactions: await loadNewestLedgerRows(prisma, vault, 500) });
  } catch (error) {
    return jsonError(error);
  }
}
