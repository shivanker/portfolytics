"use client";

import { useId, useState } from "react";
import { useRouter } from "next/navigation";
import { putAnalyticsSettings, settingsBody, type AnalyticsSettingsValues } from "@/components/settings/settings-api";

export type SettingsBenchmark = { code: string; name: string; symbol: string | null };

type Status = { kind: "idle" } | { kind: "pending" } | { kind: "saved"; text: string } | { kind: "error"; text: string; field?: keyof AnalyticsSettingsValues };

/**
 * Analytics settings: default benchmark, concentration threshold and time zone, saved
 * through `PUT /api/analytics/settings` with only the changed fields. Values stay in the
 * form on failure. A time-zone change re-assigns trades to calendar days, so the
 * valuation rebuilds.
 */
export function AnalyticsSettingsForm({
  benchmarks,
  initial,
  timeZones,
  fetchImpl
}: {
  benchmarks: readonly SettingsBenchmark[];
  initial: AnalyticsSettingsValues;
  timeZones: readonly string[];
  fetchImpl?: typeof fetch;
}) {
  const router = useRouter();
  const ids = useId();
  const [saved, setSaved] = useState(initial);
  const [draft, setDraft] = useState(initial);
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  const zones = timeZones.includes(draft.timeZone) ? timeZones : [draft.timeZone, ...timeZones];
  const dirty = draft.defaultBenchmark !== saved.defaultBenchmark || draft.thresholdPercent.trim() !== saved.thresholdPercent || draft.timeZone !== saved.timeZone;
  const pending = status.kind === "pending";

  function set<K extends keyof AnalyticsSettingsValues>(key: K, value: AnalyticsSettingsValues[K]) {
    setDraft((d) => ({ ...d, [key]: value }));
    if (status.kind !== "pending") setStatus({ kind: "idle" });
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const built = settingsBody(saved, draft);
    if (!built.ok) {
      setStatus({ kind: "error", text: built.message, field: built.field });
      return;
    }
    if (Object.keys(built.body).length === 0) {
      setSaved({ ...draft, thresholdPercent: draft.thresholdPercent.trim() });
      return;
    }
    setStatus({ kind: "pending" });
    const result = await putAnalyticsSettings(built.body, fetchImpl);
    if (!result.ok) {
      setStatus({ kind: "error", text: result.message });
      return;
    }
    const next = { ...draft, thresholdPercent: draft.thresholdPercent.trim() };
    setSaved(next);
    setDraft(next);
    setStatus({
      kind: "saved",
      text: built.body.timeZone ? "Saved. Your valuations rebuild with the new time zone; analytics pages update when it finishes." : "Saved. Analytics pages use the new settings."
    });
    router.refresh();
  }

  const fieldError = (field: keyof AnalyticsSettingsValues) => (status.kind === "error" && status.field === field ? status.text : null);

  return (
    <section className="rounded-lg border border-line bg-panel p-5" aria-labelledby={`${ids}-title`}>
      <h2 id={`${ids}-title`} className="text-lg font-semibold">
        Analytics
      </h2>
      <p className="mt-2 text-sm text-muted">Defaults for the analytics pages. A link that names a benchmark still overrides the default.</p>
      <form className="mt-4 grid gap-4 sm:grid-cols-3" onSubmit={submit} noValidate>
        <div>
          <label htmlFor={`${ids}-benchmark`} className="block text-sm font-medium">
            Default benchmark
          </label>
          <select
            id={`${ids}-benchmark`}
            className="select mt-1 w-full"
            value={draft.defaultBenchmark}
            onChange={(event) => set("defaultBenchmark", event.target.value)}
            aria-describedby={`${ids}-benchmark-help`}
          >
            {benchmarks.map((b) => (
              <option key={b.code} value={b.code}>
                {b.name}
              </option>
            ))}
          </select>
          <p id={`${ids}-benchmark-help`} className="mt-1 text-xs text-muted">
            GBP accumulating ETF proxies. Used by the shadow portfolio.
          </p>
        </div>
        <div>
          <label htmlFor={`${ids}-threshold`} className="block text-sm font-medium">
            Concentration threshold
          </label>
          <span className="mt-1 flex items-center gap-2">
            <input
              id={`${ids}-threshold`}
              className="field w-24"
              inputMode="decimal"
              value={draft.thresholdPercent}
              onChange={(event) => set("thresholdPercent", event.target.value)}
              aria-invalid={fieldError("thresholdPercent") ? true : undefined}
              aria-describedby={`${ids}-threshold-help`}
            />
            <span aria-hidden="true">%</span>
          </span>
          <p id={`${ids}-threshold-help`} className={`mt-1 text-xs ${fieldError("thresholdPercent") ? "text-loss-ink" : "text-muted"}`}>
            {fieldError("thresholdPercent") ?? "Flag a position above this share of total portfolio value. Default 10%."}
          </p>
        </div>
        <div>
          <label htmlFor={`${ids}-zone`} className="block text-sm font-medium">
            Time zone
          </label>
          <select
            id={`${ids}-zone`}
            className="select mt-1 w-full"
            value={draft.timeZone}
            onChange={(event) => set("timeZone", event.target.value)}
            aria-invalid={fieldError("timeZone") ? true : undefined}
            aria-describedby={`${ids}-zone-help`}
          >
            {zones.map((zone) => (
              <option key={zone} value={zone}>
                {zone.replace(/_/g, " ")}
              </option>
            ))}
          </select>
          <p id={`${ids}-zone-help`} className={`mt-1 text-xs ${fieldError("timeZone") ? "text-loss-ink" : "text-muted"}`}>
            {fieldError("timeZone") ?? "Assigns trade times to calendar days. Changing it rebuilds your valuations."}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3 sm:col-span-3">
          <button type="submit" className="btn btn-solid min-h-[40px]" disabled={!dirty || pending}>
            {pending ? "Saving…" : "Save analytics settings"}
          </button>
          <p className={`text-sm ${status.kind === "error" && !status.field ? "text-loss-ink" : "text-muted"}`} role={status.kind === "error" && !status.field ? "alert" : "status"}>
            {status.kind === "saved" || (status.kind === "error" && !status.field) ? status.text : ""}
          </p>
        </div>
      </form>
    </section>
  );
}
