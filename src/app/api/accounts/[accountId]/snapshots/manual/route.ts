import { jsonError, noStoreJson } from "@/lib/api/response";
import { readTextBody, requireJsonContentType } from "@/lib/api/request-body";
import {
  ingestManualSnapshot,
  MAX_MANUAL_SNAPSHOT_BYTES,
} from "@/lib/ledger/manual-snapshots";
import { prisma } from "@/lib/prisma";
import { requireApiUser } from "@/lib/security/auth";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ accountId: string }> },
) {
  try {
    const user = await requireApiUser();
    requireJsonContentType(request);
    const content = await readTextBody(request, MAX_MANUAL_SNAPSHOT_BYTES);
    const { accountId } = await params;
    const result = await ingestManualSnapshot({
      prisma,
      userId: user.id,
      accountId,
      content,
    });

    return noStoreJson(
      {
        ...result,
        counts: {
          positions: result.positionSnapshotIds.length,
          cashBalances: result.cashSnapshotIds.length,
        },
      },
      { status: 201 },
    );
  } catch (error) {
    return jsonError(error);
  }
}
