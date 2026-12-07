import { AccountType } from "@prisma/client";
import { noStoreJson } from "@/lib/api/response";
import { importRouteError } from "@/lib/import/route-errors";
import { previewStatementUpload, type AccountRequest } from "@/lib/import/statements";
import { formFromBody, inflateUpload, readBoundedBody, UploadError } from "@/lib/import/upload";
import { prisma } from "@/lib/prisma";
import { requireApiVault } from "@/lib/security/auth";
import { refuseMovedWrite } from "@/lib/security/move-lock";

/**
 * Seconds the platform lets this function run (docs/DEPLOYMENT.md "Function durations"): above
 * the staging transaction's 35 s (`LEDGER_TRANSACTION_LIMITS`) plus inflating, parsing, and
 * sealing a file at the 20,000-row cap (about 10 s measured).
 */
export const maxDuration = 120;

/**
 * Stages an uploaded statement and answers its preview (src/lib/import/statements.ts).
 *
 * The body is a multipart form, read under a hard size cap before anything else:
 * - `file`: the file gzipped by the browser (`CompressionStream("gzip")`);
 * - `fileName`: the original file name (sealed with the upload; never in a URL or a log);
 * - `format` (optional): a format id, to override detection;
 * - `accountMode` = `existing` with `accountId`, or `new` with `institutionSlug` (when the
 *   format does not fix it), `accountName`, `accountCurrency`, and optionally `accountType` and
 *   `accountNumber`: the account for a file that does not name one;
 * - `identifiedAccountType` (optional): the wrapper label for a new account the file itself names;
 * - `timeZone` (optional): for an Interactive Brokers statement, the zone its times are written in
 *   (US Eastern when absent).
 *
 * Sizes are enforced on the body, the compressed file, and the inflated text
 * (src/lib/import/upload.ts). Every refusal is a 4xx with a message about the file's size or
 * shape; nothing about its content reaches a log.
 */
function field(form: FormData, name: string): string {
  const value = form.get(name);
  return typeof value === "string" ? value : "";
}

function accountType(value: string): AccountType | undefined {
  const upper = value.trim().toUpperCase();
  return (Object.values(AccountType) as string[]).includes(upper) ? (upper as AccountType) : undefined;
}

function accountRequest(form: FormData): AccountRequest | null {
  const mode = field(form, "accountMode");
  if (mode === "existing") {
    const accountId = field(form, "accountId").trim();
    if (!accountId) throw new UploadError("Choose the account this file belongs to.");
    return { mode, accountId };
  }
  if (mode === "new") {
    return {
      mode,
      institutionSlug: field(form, "institutionSlug").trim() || undefined,
      name: field(form, "accountName"),
      currency: field(form, "accountCurrency"),
      accountType: accountType(field(form, "accountType")),
      accountNumber: field(form, "accountNumber").trim() || undefined
    };
  }
  return null;
}

export async function POST(request: Request) {
  let userId: string | null = null;
  try {
    const vault = await requireApiVault();
    refuseMovedWrite(vault);
    userId = vault.userId;
    const body = await readBoundedBody(request);
    const form = await formFromBody(body, request.headers.get("content-type"));
    const file = form.get("file");
    if (!(file instanceof Blob)) throw new UploadError("Choose a file to upload.");
    const content = inflateUpload(new Uint8Array(await file.arrayBuffer()));
    const preview = await previewStatementUpload(prisma, vault, {
      content,
      fileName: field(form, "fileName") || (file instanceof File ? file.name : ""),
      formatId: field(form, "format").trim() || undefined,
      account: accountRequest(form),
      accountType: accountType(field(form, "identifiedAccountType")),
      timeZone: field(form, "timeZone").trim() || undefined
    });
    return noStoreJson(preview);
  } catch (error) {
    return importRouteError("imports.preview_failed", userId, error);
  }
}
