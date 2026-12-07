import { jsonError, noStoreJson } from "@/lib/api/response";
import { readTextBody, requireJsonContentType } from "@/lib/api/request-body";
import {
  ingestManualSnapshot,
  MAX_MANUAL_SNAPSHOT_BYTES,
} from "@/lib/ledger/manual-snapshots";
import { prisma } from "@/lib/prisma";
import { requireApiVault } from "@/lib/security/auth";
import { refuseMovedWrite } from "@/lib/security/move-lock";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ accountId: string }> },
) {
  try {
    const vault = await requireApiVault();
    refuseMovedWrite(vault);
    requireJsonContentType(request);
    const content = await readTextBody(request, MAX_MANUAL_SNAPSHOT_BYTES);
    const { accountId } = await params;
    const result = await ingestManualSnapshot({
      prisma,
      vault,
      accountId,
      content,
    });

    return noStoreJson(
      {
        ...result,
        counts: {
          positions: result.positionCount,
          cashBalances: result.cashBalanceCount,
        },
      },
      { status: 201 },
    );
  } catch (error) {
    return jsonError(error);
  }
}
