"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { postAuth } from "@/components/auth/auth-api";

export function LoginForm() {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setLoading(true);
    setError(null);
    const form = new FormData(event.currentTarget);
    const result = await postAuth("/api/auth/login", { email: String(form.get("email") ?? ""), password: String(form.get("password") ?? "") });
    setLoading(false);
    if (!result.ok) {
      setError(result.message || "Could not sign in");
      return;
    }
    router.push("/");
    router.refresh();
  }

  return (
    <form className="mt-6 space-y-4" onSubmit={submit}>
      <label className="block text-sm font-medium">
        Email
        <input className="mt-1 w-full rounded border-line" name="email" type="email" autoComplete="username" required />
      </label>
      <label className="block text-sm font-medium">
        Password
        <input className="mt-1 w-full rounded border-line" name="password" type="password" autoComplete="current-password" required />
      </label>
      {error ? (
        <p className="rounded bg-red-50 p-3 text-sm text-red-700" role="alert">
          {error}
        </p>
      ) : null}
      <button
        className="focus-ring w-full rounded bg-teal px-4 py-2 font-medium text-white disabled:opacity-60"
        disabled={loading}
        type="submit"
      >
        {loading ? "Signing in..." : "Sign in"}
      </button>
    </form>
  );
}
