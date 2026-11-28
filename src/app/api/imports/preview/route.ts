import { AccountType, RawPayloadKind, TransactionSource } from "@prisma/client";
import { jsonError, noStoreJson } from "@/lib/api/response";
import { parseTransactionsCsv } from "@/lib/import/csv";
import { createImportPreview } from "@/lib/ledger/ingestion";
import { prisma } from "@/lib/prisma";
import { storeRawPayload } from "@/lib/raw-payloads";
import { requireApiUser, requireApiVault } from "@/lib/security/auth";

function accountType(value: FormDataEntryValue | null): AccountType | undefined {
  const raw = String(value ?? "").toUpperCase();
  return Object.values(AccountType).includes(raw as AccountType) ? (raw as AccountType) : undefined;
}

export async function POST(request: Request) {
  try {
    const vault = await requireApiVault();
    const user = await requireApiUser();
    const form = await request.formData();
    const file = form.get("file");
    if (!(file instanceof File)) {
      throw Object.assign(new Error("CSV file is required"), { status: 400 });
    }

    const content = await file.text();
    const institutionSlug = String(form.get("institutionSlug") ?? "trading212");
    const accountName = String(form.get("accountName") ?? "Imported account");
    const accountCurrency = String(form.get("accountCurrency") ?? user.baseCurrency);
    const durableAccountKey =
      String(form.get("durableAccountKey") ?? "").trim() || `${institutionSlug}-${accountName}`;

    const raw = await storeRawPayload({
      prisma,
      vault,
      kind: RawPayloadKind.CSV_TEXT,
      provider: institutionSlug,
      sourceRef: file.name,
      content,
      metadata: { filename: file.name, size: file.size }
    });

    const transactions = parseTransactionsCsv(content, {
      institutionSlug,
      accountName,
      accountCurrency,
      durableAccountKey,
      accountType: accountType(form.get("accountType"))
    });

    const batch = await createImportPreview({
      prisma,
      vault,
      filename: file.name,
      rawPayloadId: raw.id,
      provider: institutionSlug,
      source: TransactionSource.CSV,
      transactions
    });

    return noStoreJson({
      id: batch.id,
      status: batch.status,
      rowCount: batch.rowCount,
      insertedCount: batch.insertedCount,
      duplicateCount: batch.duplicateCount,
      conflictCount: batch.conflictCount,
      errorCount: batch.errorCount,
      rows: batch.rows.map((row) => ({
        id: row.id,
        rowNumber: row.rowNumber,
        disposition: row.disposition,
        errors: row.errors
      }))
    });
  } catch (error) {
    return jsonError(error);
  }
}
