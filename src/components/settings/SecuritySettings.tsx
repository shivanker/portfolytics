"use client";

import { useEffect, useId, useState } from "react";
import { useRouter } from "next/navigation";
import { PASSWORD_MIN_LENGTH, postAuth } from "@/components/auth/auth-api";
import { RecoveryCodeNotice } from "@/components/auth/RecoveryCodeNotice";

type Status = { kind: "idle" } | { kind: "pending" } | { kind: "done"; text: string } | { kind: "error"; text: string };

function StatusLine({ status }: { status: Status }) {
  if (status.kind === "done") return <p className="mt-2 text-sm text-gain-ink" role="status">{status.text}</p>;
  if (status.kind === "error") return <p className="mt-2 text-sm text-loss-ink" role="alert">{status.text}</p>;
  return null;
}

/**
 * Settings > Security: change password, a new recovery code, sign out everywhere, and the
 * time-boxed debug switch (docs/PRIVACY_MODEL.md "Debug mode"). `debugUntil` is the ISO time the user's debug
 * window closes, or null.
 */
export function SecuritySettings({ debugUntil, fetchImpl }: { debugUntil: string | null; fetchImpl?: typeof fetch }) {
  const router = useRouter();
  const ids = useId();
  const [password, setPassword] = useState<Status>({ kind: "idle" });
  const [recovery, setRecovery] = useState<Status>({ kind: "idle" });
  const [newCode, setNewCode] = useState<string | null>(null);
  const [everywhere, setEverywhere] = useState<Status>({ kind: "idle" });
  const [debug, setDebug] = useState<Status>({ kind: "idle" });
  const [until, setUntil] = useState<string | null>(debugUntil);
  const [expired, setExpired] = useState(false);
  const debugOn = until !== null && !expired;

  // The window closes by itself on the server; flip the display when it does.
  useEffect(() => {
    if (until === null) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, new Date(until).getTime() - Date.now()));
    return () => clearTimeout(timer);
  }, [until]);

  async function changePassword(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const form = new FormData(formElement);
    const currentPassword = String(form.get("currentPassword") ?? "");
    const newPassword = String(form.get("newPassword") ?? "");
    if (newPassword.length < PASSWORD_MIN_LENGTH) return setPassword({ kind: "error", text: `Use at least ${PASSWORD_MIN_LENGTH} characters.` });
    if (newPassword !== String(form.get("confirm") ?? "")) return setPassword({ kind: "error", text: "The two new passwords do not match." });
    setPassword({ kind: "pending" });
    const result = await postAuth("/api/auth/password", { currentPassword, newPassword }, fetchImpl);
    if (!result.ok) return setPassword({ kind: "error", text: result.message });
    formElement.reset();
    setPassword({ kind: "done", text: "Password changed. Other browsers have been signed out; your recovery code still works." });
  }

  async function issueRecoveryCode(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const formElement = event.currentTarget;
    const currentPassword = String(new FormData(formElement).get("currentPassword") ?? "");
    if (!currentPassword) return setRecovery({ kind: "error", text: "Enter your current password." });
    setRecovery({ kind: "pending" });
    const result = await postAuth<{ recoveryCode: string }>("/api/auth/recovery-code", { currentPassword }, fetchImpl);
    if (!result.ok) return setRecovery({ kind: "error", text: result.message });
    formElement.reset();
    setRecovery({ kind: "idle" });
    setNewCode(result.data.recoveryCode);
  }

  async function signOutEverywhere() {
    setEverywhere({ kind: "pending" });
    const result = await postAuth("/api/auth/logout-everywhere", {}, fetchImpl);
    if (!result.ok) return setEverywhere({ kind: "error", text: result.message });
    router.push("/login");
    router.refresh();
  }

  async function switchDebug(enabled: boolean) {
    setDebug({ kind: "pending" });
    const result = await postAuth<{ debugUntil: string | null }>("/api/auth/debug", enabled ? { enabled, minutes: 30 } : { enabled }, fetchImpl);
    if (!result.ok) return setDebug({ kind: "error", text: result.message });
    setExpired(false);
    setUntil(result.data.debugUntil);
    setDebug({ kind: "idle" });
  }

  return (
    <section className="rounded-lg border border-line bg-panel p-5" aria-labelledby={`${ids}-title`}>
      <h2 id={`${ids}-title`} className="text-lg font-semibold">
        Security
      </h2>
      <p className="mt-2 text-sm text-muted">
        Your portfolio data is encrypted with your key; we cannot read it while you are signed out. Your password and your recovery code are the only
        ways to unlock it.
      </p>

      <div className="mt-5 grid gap-6 lg:grid-cols-3">
        <form onSubmit={changePassword} noValidate aria-labelledby={`${ids}-password`}>
          <h3 id={`${ids}-password`} className="font-semibold">
            Change password
          </h3>
          <p className="mt-1 text-xs text-muted">Re-wraps your key under the new password. Nothing is re-encrypted, and other browsers are signed out.</p>
          <label className="mt-3 block text-sm font-medium">
            Current password
            <input className="field mt-1 w-full" name="currentPassword" type="password" autoComplete="current-password" required />
          </label>
          <label className="mt-3 block text-sm font-medium">
            New password
            <input className="field mt-1 w-full" name="newPassword" type="password" autoComplete="new-password" minLength={PASSWORD_MIN_LENGTH} maxLength={1024} required />
          </label>
          <label className="mt-3 block text-sm font-medium">
            Repeat the new password
            <input className="field mt-1 w-full" name="confirm" type="password" autoComplete="new-password" required />
          </label>
          <button className="btn btn-solid mt-3" type="submit" disabled={password.kind === "pending"}>
            {password.kind === "pending" ? "Changing..." : "Change password"}
          </button>
          <StatusLine status={password} />
        </form>

        {newCode ? (
          <div className="lg:col-span-3">
            <RecoveryCodeNotice
              recoveryCode={newCode}
              heading="Save your new recovery code"
              onDone={() => {
                setNewCode(null);
                setRecovery({ kind: "done", text: "New recovery code saved. The old one no longer works." });
              }}
            />
          </div>
        ) : (
          <form onSubmit={issueRecoveryCode} noValidate aria-labelledby={`${ids}-recovery`}>
            <h3 id={`${ids}-recovery`} className="font-semibold">
              New recovery code
            </h3>
            <p className="mt-1 text-xs text-muted">
              Issues a new code and stops the old one working. Use it if you lost your code or never saw it. Your password and sessions stay as they
              are.
            </p>
            <label className="mt-3 block text-sm font-medium">
              Current password
              <input className="field mt-1 w-full" name="currentPassword" type="password" autoComplete="current-password" required />
            </label>
            <button className="btn btn-solid mt-3" type="submit" disabled={recovery.kind === "pending"}>
              {recovery.kind === "pending" ? "Issuing..." : "Issue a new code"}
            </button>
            <StatusLine status={recovery} />
          </form>
        )}

        <div>
          <h3 className="font-semibold">Sign out everywhere</h3>
          <p className="mt-1 text-xs text-muted">Ends every session on every browser, including this one. Use it if you signed in on a device you no longer control.</p>
          <button className="btn mt-3" type="button" onClick={signOutEverywhere} disabled={everywhere.kind === "pending"}>
            {everywhere.kind === "pending" ? "Signing out..." : "Sign out everywhere"}
          </button>
          <StatusLine status={everywhere} />
        </div>

        <div>
          <h3 className="font-semibold">Diagnostic logging</h3>
          <p className="mt-1 text-xs text-muted">
            When on, the server writes detailed logs of your own requests, which can include your portfolio figures, for 30 minutes and then stops by
            itself. Turn it on only while a problem is being diagnosed.
          </p>
          <p className="mt-3 text-sm" aria-live="polite">
            {debugOn ? (
              <>
                On until{" "}
                <time dateTime={until ?? undefined} suppressHydrationWarning>
                  {new Date(until as string).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
                </time>
              </>
            ) : (
              "Off"
            )}
          </p>
          <button className="btn mt-2" type="button" onClick={() => switchDebug(!debugOn)} disabled={debug.kind === "pending"}>
            {debugOn ? "Turn off now" : "Turn on for 30 minutes"}
          </button>
          <StatusLine status={debug} />
        </div>
      </div>
    </section>
  );
}
