"use client";

import { useId, useState } from "react";
import { useRouter } from "next/navigation";

/**
 * The one-time recovery code screen (sign-up and recovery). The code is held only in this
 * component's state; it is never stored by the server. Continuing requires confirming that
 * the code has been saved.
 */
export function RecoveryCodeNotice({ recoveryCode, heading = "Save your recovery code" }: { recoveryCode: string; heading?: string }) {
  const router = useRouter();
  const ids = useId();
  const [saved, setSaved] = useState(false);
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
      <label className="flex items-start gap-2 text-sm font-medium">
        <input type="checkbox" className="mt-[3px] rounded border-line" checked={saved} onChange={(event) => setSaved(event.target.checked)} />
        I have saved my recovery code somewhere safe.
      </label>
      <button type="button" className="focus-ring w-full rounded bg-teal px-4 py-2 font-medium text-white disabled:opacity-60" disabled={!saved} onClick={done}>
        Continue
      </button>
    </div>
  );
}
