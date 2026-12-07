/**
 * The vault context: the user id, role, per-user keys, and debug flag of one signed-in
 * request or one unlocked script run (docs/PRIVACY_MODEL.md "Session", "Rules for code" 2
 * and 7).
 *
 * - Pages and routes get one from `requireVault()` / `requireApiVault()` in
 *   `src/lib/security/auth.ts`, which build it from the session cookie.
 * - Operations scripts get one from `unlockScriptVault()` below, with the user's password or
 *   recovery code. There is no other way to make one: no operator bypass.
 *
 * Pass the context explicitly. Never store it (or its keys) in module state, a cache shared
 * between requests, or anything serialised. To make an accident harder, the keys live in a
 * private field: `JSON.stringify`, `util.inspect`, `console.log`, and React's server-to-client
 * serialisation (which refuses class instances) never see them.
 */
import { inspect } from "node:util";
import type { PrismaClient, UserRole } from "@prisma/client";
import { prepareIndexKey, preparePayloadKey, type PreparedIndexKey, type PreparedPayloadKey, type VaultKeys } from "@/lib/vault/crypto";

export interface VaultContextInit {
  readonly userId: string;
  readonly role: UserRole;
  readonly keys: VaultKeys;
  readonly debug: boolean;
  /** When the user moved to the new version (`User.docMigratedAt`), from the session; absent otherwise. */
  readonly movedAt?: Date | null;
}

export class VaultContext {
  readonly userId: string;
  readonly role: UserRole;
  /** True while this user's time-boxed debug window is open; `log.debug` reads it. */
  readonly debug: boolean;
  /**
   * When the user moved to the new version, as the session read it (null when not moved, and in
   * scripts and tests). Routes that write refuse a moved user early with it (`refuseMovedWrite`);
   * the writers' lock (`src/lib/security/move-lock.ts`) does not rely on it.
   */
  readonly movedAt: Date | null;
  readonly #keys: VaultKeys;
  readonly #prepared: { readonly payloadKey: PreparedPayloadKey; readonly indexKey: PreparedIndexKey };

  constructor(init: VaultContextInit) {
    this.userId = init.userId;
    this.role = init.role;
    this.debug = init.debug;
    this.movedAt = init.movedAt ?? null;
    this.#keys = Object.freeze({ ...init.keys });
    this.#prepared = Object.freeze({ payloadKey: preparePayloadKey(this.#keys.payloadKey), indexKey: prepareIndexKey(this.#keys.indexKey) });
    Object.freeze(this);
  }

  /** The payload key, index key, and private-key wrapping key, derived from the data key. */
  get keys(): VaultKeys {
    return this.#keys;
  }

  /**
   * The payload and index keys imported once for this request or script run (see
   * `PreparedKey`): the vault repositories seal, open, and index with these. Same output as
   * the raw keys, faster per row.
   */
  get preparedKeys(): { readonly payloadKey: PreparedPayloadKey; readonly indexKey: PreparedIndexKey } {
    return this.#prepared;
  }

  toJSON(): { userId: string; role: UserRole; debug: boolean } {
    return { userId: this.userId, role: this.role, debug: this.debug };
  }

  [inspect.custom](): string {
    return `VaultContext { userId: ${JSON.stringify(this.userId)}, role: ${this.role}, debug: ${this.debug}, keys: [redacted] }`;
  }
}

// ---------------------------------------------------------------------------------------
// Scripts
// ---------------------------------------------------------------------------------------

export interface ScriptUnlockOptions {
  /** Defaults to `process.argv`. Reads `--user <email>` and the `--recovery-code` flag. */
  argv?: readonly string[];
  /** Defaults to `process.env`. Reads PORTFOLYTICS_PASSWORD / PORTFOLYTICS_RECOVERY_CODE. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Defaults to the shared client from `src/lib/prisma.ts`. */
  prisma?: PrismaClient;
  /** Asks for the secret when the environment does not supply it. Defaults to a TTY prompt with echo off. */
  prompt?: (question: string) => Promise<string>;
}

export interface ScriptVault {
  readonly context: VaultContext;
  readonly user: { readonly id: string; readonly email: string; readonly role: UserRole; readonly baseCurrency: string };
}

/** Thrown for every unlock failure; the message never includes the secret. */
export class ScriptUnlockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ScriptUnlockError";
  }
}

export const SCRIPT_UNLOCK_USAGE =
  "Unlock with --user <email>. The password comes from PORTFOLYTICS_PASSWORD or a prompt; " +
  "add --recovery-code to unlock with the recovery code instead (PORTFOLYTICS_RECOVERY_CODE or a prompt).";

function argValue(argv: readonly string[], name: string): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === `--${name}`) return argv[i + 1];
    if (argv[i].startsWith(`--${name}=`)) return argv[i].slice(name.length + 3);
  }
  return undefined;
}

/** Reads one line from the terminal without echoing it (for passwords and recovery codes). */
export async function promptHidden(question: string): Promise<string> {
  const { createInterface } = await import("node:readline");
  if (!process.stdin.isTTY) throw new ScriptUnlockError(`No terminal to prompt on. ${SCRIPT_UNLOCK_USAGE}`);
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  const output = rl as unknown as { _writeToOutput?: (text: string) => void };
  let muted = false;
  const original = output._writeToOutput?.bind(rl);
  output._writeToOutput = (text: string) => {
    if (!muted) original?.(text);
  };
  try {
    return await new Promise<string>((resolve) => {
      rl.question(question, (answer) => resolve(answer));
      muted = true;
    });
  } finally {
    process.stdout.write("\n");
    rl.close();
  }
}

/**
 * Builds a vault context for an operations script from `--user <email>` and the user's
 * password (PORTFOLYTICS_PASSWORD or a hidden prompt), or with `--recovery-code`, their
 * recovery code. Verifies exactly as sign-in does (verifier, unwrap, key check) but does not
 * touch sign-in throttling, re-wrap keys, or change the session epoch.
 *
 *   const { context, user } = await unlockScriptVault();
 */
export async function unlockScriptVault(options: ScriptUnlockOptions = {}): Promise<ScriptVault> {
  const argv = options.argv ?? process.argv;
  const env = options.env ?? process.env;
  const email = argValue(argv, "user")?.trim().toLowerCase();
  if (!email || email.startsWith("--")) throw new ScriptUnlockError(SCRIPT_UNLOCK_USAGE);
  const useRecovery = argv.includes("--recovery-code");
  const prompt = options.prompt ?? promptHidden;

  const db = options.prisma ?? (await import("@/lib/prisma")).prisma;
  const { unlockWithPassword, unlockWithRecoveryCode, verifyDataKey } = await import("@/lib/security/ceremony");

  const secret = useRecovery
    ? env.PORTFOLYTICS_RECOVERY_CODE || (await prompt(`Recovery code for ${email}: `))
    : env.PORTFOLYTICS_PASSWORD || (await prompt(`Password for ${email}: `));
  if (!secret) throw new ScriptUnlockError(SCRIPT_UNLOCK_USAGE);

  const user = await db.user.findUnique({ where: { email } });
  if (!user) throw new ScriptUnlockError("Unlock failed: unknown user, or wrong password or recovery code.");

  const dataKey = useRecovery
    ? unlockWithRecoveryCode(user, secret)
    : await unlockWithPassword(user, secret).then((result) => (result.ok ? result.dataKey : null));
  if (!dataKey) throw new ScriptUnlockError("Unlock failed: unknown user, or wrong password or recovery code.");
  const keys = verifyDataKey(user, dataKey);
  dataKey.fill(0);
  if (!keys) throw new ScriptUnlockError("Unlock failed: the stored keys do not match.");

  return {
    context: new VaultContext({ userId: user.id, role: user.role, keys, debug: false }),
    user: { id: user.id, email: user.email, role: user.role, baseCurrency: user.baseCurrency }
  };
}
