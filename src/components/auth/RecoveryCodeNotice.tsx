"use client";

import { useId, useState } from "react";
import { useRouter } from "next/navigation";

/** Upper case, no separators, and Crockford's look-alikes read as the server reads them. */
export function normalizeRecoveryCode(text: string): string {
  return text.toUpperCase().replace(/[^0-9A-Z]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
}

/** How many characters of the code the user types back (its last two groups). */
export const TYPE_BACK_LENGTH = 8;

/**
 * The one-time recovery code screen (sign-up, recovery, and a new code from Settings). The code
 * is held only in this component's state; it is never stored by the server. Continuing requires
 * typing the code's last two groups back (review finding 3), so a code is not lost to a click.
 * `onDone` replaces the default (go to the overview).
 */
export function RecoveryCodeNotice({
  recoveryCode,
  heading = "Save your recovery code",
  onDone
}: {
  recoveryCode: string;
  heading?: string;
  onDone?: () => void;
}) {
  const router = useRouter();
  const ids = useId();
  const [typed, setTyped] = useState("");
  const saved = normalizeRecoveryCode(typed) === normalizeRecoveryCode(recoveryCode).slice(-TYPE_BACK_LENGTH);
  const [copied, setCopied] = useState<"idle" | "copied" | "failed">("idle");

  async function copy() {
    try {
      await navigator.clipboard.writeText(recoveryCode);
      setCopied("copied");
    } catch {
      setCopied("failed");
    }
  }

  function done() {
    if (!saved) return;
    if (onDone) return onDone();
    router.push("/");
    router.refresh();
  }

  return (
    <div className="mt-6 space-y-4" aria-labelledby={`${ids}-title`} role="region">
      <h2 id={`${ids}-title`} className="text-lg font-semibold">
        {heading}
      </h2>
      <p className="text-sm text-muted">
        Your portfolio data is encrypted with your key; we cannot read it while you are signed out. If you forget your password, this code is the only
        way back in.
      </p>
      <div className="rounded-lg border border-line bg-paper p-4">
        <p className="break-all text-center font-mono text-[17px] font-semibold tracking-[0.08em] text-ink" aria-label="Recovery code">
          {recoveryCode}
        </p>
        <div className="mt-3 flex justify-center">
          <button type="button" className="btn" onClick={copy}>
            {copied === "copied" ? "Copied" : "Copy code"}
          </button>
        </div>
        <p className="mt-2 text-center text-xs text-muted" aria-live="polite">
          {copied === "failed" ? "Could not copy. Select the code and copy it, or write it down." : copied === "copied" ? "Copied to the clipboard." : ""}
        </p>
      </div>
      <p className="rounded border border-wash-line bg-wash p-3 text-sm">
        <strong className="font-semibold">This code is shown only once.</strong> Store it apart from your password, for example in a password manager
        or on paper. If you lose both your password and this code, your data cannot be recovered, by you or by us.
      </p>
      <label className="block text-sm font-medium">
        To show you have saved it, type the last two groups of the code
        <input
          className="mt-1 w-full rounded border-line font-mono uppercase tracking-[0.08em]"
          name="recoveryCodeCheck"
          type="text"
          autoComplete="off"
          spellCheck={false}
          maxLength={16}
          value={typed}
          onChange={(event) => setTyped(event.target.value)}
          aria-describedby={`${ids}-check-help`}
        />
        <span id={`${ids}-check-help`} className="mt-1 block text-xs font-normal text-muted" aria-live="polite">
          {typed && !saved ? "That does not match the end of the code yet." : "For example XXXX-XXXX. Case and hyphens do not matter."}
        </span>
      </label>
      <button type="button" className="focus-ring w-full rounded bg-teal px-4 py-2 font-medium text-white disabled:opacity-60" disabled={!saved} onClick={done}>
        Continue
      </button>
    </div>
  );
}
