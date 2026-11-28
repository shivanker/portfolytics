"use client";

import { useState } from "react";
import { PASSWORD_MIN_LENGTH, postAuth } from "@/components/auth/auth-api";
import { RecoveryCodeNotice } from "@/components/auth/RecoveryCodeNotice";

/** Recovery: email, recovery code, and a new password; then the new recovery code. */
export function RecoverForm() {
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [recoveryCode, setRecoveryCode] = useState<string | null>(null);

  if (recoveryCode) return <RecoveryCodeNotice recoveryCode={recoveryCode} heading="Save your new recovery code" />;

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    const form = new FormData(event.currentTarget);
    const newPassword = String(form.get("newPassword") ?? "");
    if (newPassword.length < PASSWORD_MIN_LENGTH) return setError(`Use a password of at least ${PASSWORD_MIN_LENGTH} characters.`);
    if (newPassword !== String(form.get("confirm") ?? "")) return setError("The two passwords do not match.");
    setLoading(true);
    const result = await postAuth<{ recoveryCode: string }>("/api/auth/recover", {
      email: String(form.get("email") ?? ""),
      recoveryCode: String(form.get("recoveryCode") ?? ""),
      newPassword
    });
    setLoading(false);
    if (!result.ok) return setError(result.message);
    setRecoveryCode(result.data.recoveryCode);
  }

  return (
    <form className="mt-6 space-y-4" onSubmit={submit}>
      <label className="block text-sm font-medium">
        Email
        <input className="mt-1 w-full rounded border-line" name="email" type="email" autoComplete="username" required />
      </label>
      <label className="block text-sm font-medium">
        Recovery code
        <input
          className="mt-1 w-full rounded border-line font-mono uppercase"
          name="recoveryCode"
          type="text"
          autoComplete="off"
          spellCheck={false}
          placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX"
          required
        />
      </label>
      <label className="block text-sm font-medium">
        New password
        <input
          className="mt-1 w-full rounded border-line"
          name="newPassword"
          type="password"
          autoComplete="new-password"
          minLength={PASSWORD_MIN_LENGTH}
          maxLength={1024}
          required
        />
      </label>
      <label className="block text-sm font-medium">
        Repeat the new password
        <input className="mt-1 w-full rounded border-line" name="confirm" type="password" autoComplete="new-password" required />
      </label>
      {error ? (
        <p className="rounded bg-red-50 p-3 text-sm text-red-700" role="alert">
          {error}
        </p>
      ) : null}
      <button className="focus-ring w-full rounded bg-teal px-4 py-2 font-medium text-white disabled:opacity-60" disabled={loading} type="submit">
        {loading ? "Recovering..." : "Set new password"}
      </button>
    </form>
  );
}
