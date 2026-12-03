/**
 * What an operations script prints for a failure on the operator's terminal.
 *
 * Expected failures carry a fixed message written for the operator, and it is printed: a usage
 * mistake (`UsageError`), a check of the script's own that stopped it (`ScriptRefusal`), a failed
 * unlock (`ScriptUnlockError`), and a decision a library
 * refused with an HTTP status (`status` 400 to 499, the same message the app's route answers).
 * Any other error is unexpected and its message is never printed, since Prisma, Decimal, and
 * parser messages can embed values: only its class, code, and location (`safeError`).
 */
import fs from "node:fs";
import type { z } from "zod";
import { safeError } from "@/lib/log";
import { ScriptUnlockError } from "@/lib/vault/context";

/**
 * A check the script ran stopped it (the problems behind it were printed first); its message is
 * fixed and the operator's to read.
 */
export class ScriptRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScriptRefusal";
  }
}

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
  if (error instanceof UsageError || error instanceof ScriptRefusal || error instanceof ScriptUnlockError || refusal(error)) return error.message;
  const safe = safeError(error);
  return `Failed unexpectedly: ${safe.class}${safe.code ? ` (${safe.code})` : ""}${safe.at ? ` at ${safe.at}` : ""}. The message is not printed: it could carry a private value.`;
}

/**
 * Runs a step that only reads the operator's own input (a file, a pure reader of it, a profile
 * check: no database, network, or other user's data). What it throws is about that input, written
 * by the reader for the person running the script on their own host, so it becomes a
 * `ScriptRefusal` and is printed. Never wrap a step that touches the database in this.
 */
export function readInput<T>(what: string, read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (error instanceof UsageError || error instanceof ScriptRefusal) throw error;
    throw new ScriptRefusal(`${what}: ${error instanceof Error ? error.message : "could not be read"}`);
  }
}

/** A profile file read and checked against its schema; a mistake in it is a `UsageError` naming each field. */
export function readProfile<T>(schema: z.ZodType<T>, file: string): T {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    throw new UsageError(`Cannot read the profile ${file}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new UsageError(`The profile ${file} is not JSON`);
  }
  const parsed = schema.safeParse(json);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.slice(0, 20).map((issue) => `  - ${issue.path.map(String).join(".") || "(the profile)"}: ${issue.message}`);
  throw new UsageError(`The profile ${file} is not valid:\n${issues.join("\n")}${parsed.error.issues.length > 20 ? `\n  ... and ${parsed.error.issues.length - 20} more` : ""}`);
}
