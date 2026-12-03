/**
 * What an operations script prints for a failure on the operator's terminal.
 *
 * Expected failures carry a fixed message written for the operator, and it is printed: a usage
 * mistake (`UsageError`), a failed unlock (`ScriptUnlockError`), and a decision a library
 * refused with an HTTP status (`status` 400 to 499, the same message the app's route answers).
 * Any other error is unexpected and its message is never printed, since Prisma, Decimal, and
 * parser messages can embed values: only its class, code, and location (`safeError`).
 */
import { safeError } from "@/lib/log";
import { ScriptUnlockError } from "@/lib/vault/context";

/** A mistake in how the script was run; its message is the operator's to read. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

function refusal(error: unknown): error is Error & { status: number } {
  if (!(error instanceof Error)) return false;
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" && status >= 400 && status < 500;
}

export function operatorErrorText(error: unknown): string {
  if (error instanceof UsageError || error instanceof ScriptUnlockError || refusal(error)) return error.message;
  const safe = safeError(error);
  return `Failed unexpectedly: ${safe.class}${safe.code ? ` (${safe.code})` : ""}${safe.at ? ` at ${safe.at}` : ""}. The message is not printed: it could carry a private value.`;
}
