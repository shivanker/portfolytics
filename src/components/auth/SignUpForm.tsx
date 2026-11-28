"use client";

import { useState } from "react";
import { PASSWORD_MIN_LENGTH, postAuth } from "@/components/auth/auth-api";
import { RecoveryCodeNotice } from "@/components/auth/RecoveryCodeNotice";

/** Sign-up: email, password twice, and the invite code in invite mode; then the recovery code. */
export function SignUpForm({ needsInvite }: { needsInvite: boolean }) {
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [recoveryCode, setRecoveryCode] = useState<string | null>(null);

  if (recoveryCode) return <RecoveryCodeNotice recoveryCode={recoveryCode} />;

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    const form = new FormData(event.currentTarget);
    const password = String(form.get("password") ?? "");
    if (password.length < PASSWORD_MIN_LENGTH) return setError(`Use a password of at least ${PASSWORD_MIN_LENGTH} characters.`);
    if (password !== String(form.get("confirm") ?? "")) return setError("The two passwords do not match.");
    setLoading(true);
    const result = await postAuth<{ recoveryCode: string }>("/api/auth/signup", {
      email: String(form.get("email") ?? ""),
      password,
      ...(needsInvite ? { inviteCode: String(form.get("inviteCode") ?? "") } : {})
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
        Password
        <input
          className="mt-1 w-full rounded border-line"
          name="password"
          type="password"
          autoComplete="new-password"
          minLength={PASSWORD_MIN_LENGTH}
          maxLength={1024}
          required
          aria-describedby="signup-password-help"
        />
        <span id="signup-password-help" className="mt-1 block text-xs font-normal text-muted">
          At least {PASSWORD_MIN_LENGTH} characters. A long passphrase is best: it protects the key to your data.
        </span>
      </label>
      <label className="block text-sm font-medium">
        Repeat the password
        <input className="mt-1 w-full rounded border-line" name="confirm" type="password" autoComplete="new-password" required />
      </label>
      {needsInvite ? (
        <label className="block text-sm font-medium">
          Invite code
          <input className="mt-1 w-full rounded border-line" name="inviteCode" type="text" autoComplete="off" spellCheck={false} required />
        </label>
      ) : null}
      {error ? (
        <p className="rounded bg-red-50 p-3 text-sm text-red-700" role="alert">
          {error}
        </p>
      ) : null}
      <button className="focus-ring w-full rounded bg-teal px-4 py-2 font-medium text-white disabled:opacity-60" disabled={loading} type="submit">
        {loading ? "Creating your keys..." : "Create account"}
      </button>
    </form>
  );
}
