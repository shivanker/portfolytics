"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { SnapTradeAuthMode } from "@prisma/client";

export function SnapTradeForm({ configured, authMode }: { configured: boolean; authMode: SnapTradeAuthMode }) {
  const router = useRouter();
  const [message, setMessage] = useState<string | null>(configured ? "SnapTrade BYOK is configured." : null);
  const [error, setError] = useState<string | null>(null);
  const [portalUrl, setPortalUrl] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [linking, setLinking] = useState(false);
  const [selectedMode, setSelectedMode] = useState(authMode);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setError(null);
    setMessage(null);
    setPortalUrl(null);
    const element = event.currentTarget;
    const form = new FormData(element);
    try {
      const response = await fetch("/api/snaptrade/credentials", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          authMode: selectedMode,
          clientId: form.get("clientId"),
          consumerKey: form.get("consumerKey")
        })
      });
      const body = await response.json();
      if (!response.ok) {
        setError(body.error ?? "Could not save credentials");
        return;
      }
      element.reset();
      setPortalUrl(body.redirectURI ?? null);
      setMessage(body.redirectURI
        ? "SnapTrade credentials saved. Open the SnapTrade portal below to connect your brokerage. The link expires in five minutes."
        : "SnapTrade credentials saved. Generate a broker link to connect your account, or sync if it is already connected in SnapTrade.");
      router.refresh();
    } catch {
      setError("Could not reach Portfolytics. Please try saving again.");
    } finally {
      setSaving(false);
    }
  }

  async function generatePortal() {
    if (linking) return;
    setLinking(true);
    setError(null);
    setPortalUrl(null);
    try {
      const response = await fetch("/api/snaptrade/portal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({})
      });
      const body = await response.json();
      if (!response.ok) {
        setError(body.error ?? "Could not generate portal URL");
        return;
      }
      setPortalUrl(body.redirectURI);
    } catch {
      setError("Could not reach Portfolytics. Please try generating the link again.");
    } finally {
      setLinking(false);
    }
  }

  return (
    <section className="rounded-lg border border-line bg-panel p-5">
      <h2 className="text-lg font-semibold">SnapTrade BYOK</h2>
      <p className="mt-2 text-sm text-slate-600">
        Connect your own brokerage accounts with a SnapTrade Personal API key. Secrets are encrypted at rest.
      </p>
      <p className="mt-2 text-sm text-slate-600">
        Create a Personal account in the{" "}
        <a className="underline" href="https://dashboard.snaptrade.com" target="_blank" rel="noreferrer">SnapTrade dashboard</a>,
        verify your email, enable two-factor authentication, then create an API key. Enter your SnapTrade key here;
        your Trading 212 API credentials go in the SnapTrade portal.
      </p>
      <form className="mt-5 grid gap-4 md:grid-cols-2" onSubmit={submit}>
        <label className="text-sm font-medium md:col-span-2">
          SnapTrade account type
          <select
            className="mt-1 w-full rounded border-line disabled:opacity-60"
            name="authMode"
            value={selectedMode}
            onChange={(event) => setSelectedMode(event.target.value as SnapTradeAuthMode)}
            disabled={configured || saving}
          >
            <option value="PERSONAL">Personal — my own brokerage accounts</option>
            <option value="COMMERCIAL">Commercial — developer app key</option>
          </select>
        </label>
        <label className="text-sm font-medium">
          Client ID
          <input className="mt-1 w-full rounded border-line" name="clientId" autoComplete="off" required />
        </label>
        <label className="text-sm font-medium">
          Consumer key
          <input className="mt-1 w-full rounded border-line" name="consumerKey" type="password" autoComplete="new-password" required />
        </label>
        <div className="md:col-span-2">
          <button className="focus-ring rounded bg-teal px-4 py-2 font-medium text-white disabled:opacity-50" type="submit" disabled={saving}>
            {saving ? "Verifying credentials…" : "Save encrypted credentials"}
          </button>
        </div>
      </form>
      {message ? <p className="mt-4 rounded bg-emerald-50 p-3 text-sm text-emerald-800">{message}</p> : null}
      {error ? <p className="mt-4 rounded bg-red-50 p-3 text-sm text-red-700">{error}</p> : null}
      <div className="mt-5 border-t border-line pt-5">
        <button className="focus-ring rounded border border-line px-4 py-2 font-medium disabled:opacity-50" onClick={generatePortal} type="button" disabled={!configured || saving || linking}>
          {linking ? "Generating link…" : "Generate broker link"}
        </button>
        {portalUrl ? (
          <a className="ml-3 inline-block rounded bg-ink px-4 py-2 font-medium text-white" href={portalUrl} rel="noreferrer" target="_blank">
            Open SnapTrade portal
          </a>
        ) : null}
      </div>
    </section>
  );
}
