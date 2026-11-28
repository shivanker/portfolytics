"use client";

import { useId, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import type { ClassificationEditorRow, ClassificationSource, DiversificationData, Instant, SectionError } from "@/lib/analytics/types";
import { formatInstant } from "@/lib/ui/format";
import { EmptyState, SectionErrorState } from "@/components/analytics/shared/states";
import {
  changedFields,
  clearClassification,
  EDITABLE_FIELDS,
  effectiveDraft,
  invalidFields,
  saveClassification,
  suppliedDraft,
  type ClassificationDraft,
  type EditableField
} from "@/components/analytics/diversification/classification-api";
import { EDITOR_ID, useDiversificationState } from "@/components/analytics/diversification/DiversificationState";

export const SOURCE_LABELS: Record<ClassificationSource, string> = {
  user: "Your override",
  seed: "Curated mapping",
  provider: "Provider data",
  heuristic: "Name and listing rules",
  none: "Not classified"
};

type Options = DiversificationData["classificationOptions"];
type Change = { field: EditableField; label: string; before: string; after: string };
type Status =
  | { kind: "idle" }
  | { kind: "pending"; action: "save" | "clear" }
  | { kind: "saved"; action: "save" | "clear"; name: string; changes: Change[]; at: Instant }
  | { kind: "error"; action: "save" | "clear"; message: string };

function optionLabel(options: Options, field: EditableField, value: string): string {
  return options[field].find((o) => o.value === value)?.label ?? (value || "—");
}

/** Before/after pairs for the fields a draft changes. */
export function describeChanges(base: ClassificationDraft, draft: ClassificationDraft, options: Options): Change[] {
  return EDITABLE_FIELDS.filter(({ field }) => draft[field] !== base[field]).map(({ field, label }) => ({
    field,
    label,
    before: optionLabel(options, field, base[field]),
    after: optionLabel(options, field, draft[field])
  }));
}

function ChangeList({ changes }: { changes: Change[] }) {
  return (
    <ul className="m-0 list-none p-0">
      {changes.map((c) => (
        <li key={c.field}>
          {c.label}: <span className="text-muted">{c.before}</span> <span aria-hidden="true">→</span>
          <span className="sr-only">to</span> <strong className="font-[650]">{c.after}</strong>
        </li>
      ))}
    </ul>
  );
}

/**
 * The classification editor (DESIGN_SPEC "Classification editor"): a native instrument
 * picker and asset class, sector and region selects, each with its current effective value
 * and source (owner override, curated mapping, provider hint, rules, or Unclassified). Save
 * sends only the changed fields; "Use supplied classification" clears the override. Save is
 * disabled while pending; on success the page reloads its analysis with the new labels; on
 * failure the draft stays and Retry repeats the action. Drafts are kept per instrument.
 * No ledger row is ever edited.
 */
export function ClassificationEditor({
  rows,
  options,
  error,
  fetchImpl
}: {
  rows: readonly ClassificationEditorRow[];
  options: Options;
  error: SectionError | null;
  /** For tests. */
  fetchImpl?: typeof fetch;
}) {
  const router = useRouter();
  const { editorOpen, setEditorOpen, editId, setEditId } = useDiversificationState();
  const ids = useId();
  const sorted = useMemo(
    () => [...rows].sort((a, b) => Number(b.isOpen) - Number(a.isOpen) || a.name.localeCompare(b.name, "en-GB", { sensitivity: "base" })),
    [rows]
  );
  // The editor is keyed by the user's instrument token (also mirrored to ?edit=), never the catalogue id.
  const row = sorted.find((r) => r.instrumentToken === editId) ?? sorted[0] ?? null;
  const [drafts, setDrafts] = useState<Record<string, ClassificationDraft>>({});
  const [status, setStatus] = useState<Status>({ kind: "idle" });

  const base = row ? effectiveDraft(row) : null;
  const draft = row ? drafts[row.instrumentToken] ?? base! : null;
  const changes = row && base && draft ? describeChanges(base, draft, options) : [];
  const body = row && draft ? changedFields(row, draft) : {};
  const invalid = draft ? invalidFields(draft, options).filter((f) => f in body) : [];
  const pending = status.kind === "pending";
  const hasOverride = Boolean(row?.override && Object.values(row.override).some((v) => v !== null && v !== undefined && v !== ""));
  const overrideExtras = row?.override ? Object.keys(row.override).filter((k) => k === "vehicle" || k === "country") : [];

  function setField(field: EditableField, value: string) {
    if (!row || !draft) return;
    setDrafts((d) => ({ ...d, [row.instrumentToken]: { ...draft, [field]: value } }));
    if (status.kind === "saved" || status.kind === "error") setStatus({ kind: "idle" });
  }

  async function run(action: "save" | "clear") {
    if (!row || !draft || !base) return;
    const target = row;
    const before = base;
    const after = action === "save" ? draft : suppliedDraft(row);
    setStatus({ kind: "pending", action });
    const result =
      action === "save"
        ? await saveClassification(target.instrumentToken, changedFields(target, draft), target.overrideUpdatedAt, fetchImpl)
        : await clearClassification(target.instrumentToken, target.overrideUpdatedAt, fetchImpl);
    if (result.ok) {
      // Keep the draft at the new effective values: once the refreshed page arrives it equals
      // them, so nothing reads as unsaved and Save disables itself.
      setDrafts((d) => ({ ...d, [target.instrumentToken]: after }));
      setStatus({ kind: "saved", action, name: target.name, changes: describeChanges(before, after, options), at: result.updatedAt ?? new Date().toISOString() });
      router.refresh();
      return;
    }
    setStatus({ kind: "error", action, message: result.message });
    if (result.conflict) router.refresh();
  }

  return (
    <details
      id={EDITOR_ID}
      className="panel my-4 scroll-mt-4 max-sm:my-3"
      open={editorOpen}
      onToggle={(event) => setEditorOpen((event.currentTarget as HTMLDetailsElement).open)}
    >
      <summary className="cursor-pointer">
        <h2 className="inline text-[15px] font-heavy tracking-[-0.012em]">Classification editor</h2> <span className="text-meta">· Asset class, sector and region</span>
      </summary>
      {error ? (
        <div className="mt-3">
          <SectionErrorState name="classifications" error={error} />
        </div>
      ) : !row || !draft || !base ? (
        <EmptyState className="mt-3">No instruments to classify yet.</EmptyState>
      ) : (
        <form
          className="pt-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (!pending && changes.length && !invalid.length) void run("save");
          }}
        >
          <p className="text-sub mb-3">
            Labels describe instruments, not transactions: saving changes only how this instrument is grouped for you. Your override wins over the curated
            mapping, then provider data, then Unclassified.
          </p>
          <div className="grid grid-cols-[minmax(220px,1.4fr)_repeat(3,minmax(150px,1fr))] items-start gap-3 max-[1100px]:grid-cols-2 max-sm:grid-cols-1">
            <div>
              <label htmlFor={`${ids}-instrument`} className="text-meta block">
                Instrument
              </label>
              <select
                id={`${ids}-instrument`}
                className="select mt-1 w-full"
                value={row.instrumentToken}
                onChange={(event) => {
                  setEditId(event.target.value);
                  setStatus({ kind: "idle" });
                }}
              >
                {[true, false].map((open) => {
                  const group = sorted.filter((r) => r.isOpen === open);
                  if (!group.length) return null;
                  return (
                    <optgroup key={String(open)} label={open ? "Open positions" : "Closed positions"}>
                      {group.map((r) => (
                        <option key={r.instrumentToken} value={r.instrumentToken}>
                          {r.name}
                          {r.symbol ? ` (${r.symbol})` : ""}
                          {r.override ? " · your override" : ""}
                        </option>
                      ))}
                    </optgroup>
                  );
                })}
              </select>
              <p className="text-meta mt-1">{hasOverride && row.overrideUpdatedAt ? `Override last changed ${formatInstant(row.overrideUpdatedAt)}.` : "No override: supplied values apply."}</p>
            </div>
            {EDITABLE_FIELDS.map(({ field, label }) => {
              const current = row.resolved[field];
              const supplied = row.supplied[field];
              const list = options[field].some((o) => o.value === draft[field]) ? options[field] : [...options[field], { value: draft[field], label: optionLabel(options, field, draft[field]) }];
              return (
                <div key={field}>
                  <label htmlFor={`${ids}-${field}`} className="text-meta block">
                    {label}
                  </label>
                  <select
                    id={`${ids}-${field}`}
                    className="select mt-1 w-full"
                    value={draft[field]}
                    aria-describedby={`${ids}-${field}-source`}
                    aria-invalid={invalid.includes(field) || undefined}
                    onChange={(event) => setField(field, event.target.value)}
                  >
                    {list.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                  <p id={`${ids}-${field}-source`} className="text-meta mt-1">
                    Current: <span className="text-ink">{optionLabel(options, field, current.value)}</span> · {SOURCE_LABELS[current.source]}
                    {current.source === "user" ? (
                      <>
                        <br />
                        Supplied: {optionLabel(options, field, supplied.value)} · {SOURCE_LABELS[supplied.source]}
                      </>
                    ) : null}
                  </p>
                </div>
              );
            })}
          </div>

          {changes.length ? (
            <div className="mt-3 rounded-md border border-wash-line bg-wash px-3 py-2 text-compact">
              <p className="font-[650]">Unsaved changes for {row.name}</p>
              <ChangeList changes={changes} />
            </div>
          ) : null}
          {invalid.length ? (
            <p role="alert" className="mt-2 text-compact text-loss-ink">
              Choose {invalid.map((f) => EDITABLE_FIELDS.find((x) => x.field === f)!.label.toLowerCase()).join(" and ")} from the list.
            </p>
          ) : null}

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button type="submit" className="btn btn-solid min-h-[40px]" disabled={pending || changes.length === 0 || invalid.length > 0}>
              {pending && status.action === "save" ? "Saving…" : "Save classification"}
            </button>
            <button type="button" className="btn min-h-[40px]" disabled={pending || !hasOverride} onClick={() => void run("clear")}>
              {pending && status.action === "clear" ? "Restoring…" : "Use supplied classification"}
            </button>
            {hasOverride && overrideExtras.length ? <span className="text-meta">Also clears your {overrideExtras.join(" and ")} override.</span> : null}
          </div>

          <div className="mt-2 text-compact" aria-live="polite">
            {status.kind === "pending" ? <p className="text-muted">{status.action === "save" ? "Saving your classification…" : "Restoring the supplied classification…"}</p> : null}
            {status.kind === "saved" ? (
              <div className="rounded-md border border-wash-line bg-panel px-3 py-2">
                <p>
                  <strong className="font-[650]">{status.action === "save" ? "Saved" : "Supplied classification restored"}</strong> for {status.name} at{" "}
                  {formatInstant(status.at)}. Allocation views, including the history, now use it.
                </p>
                {status.changes.length ? <ChangeList changes={status.changes} /> : null}
              </div>
            ) : null}
          </div>
          {status.kind === "error" ? (
            <div role="alert" className="mt-2 rounded-md border border-berry/40 bg-heat-neg-1 px-3 py-2 text-compact text-loss-ink">
              <p>{status.message}</p>
              <button type="button" className="btn mt-2" onClick={() => void run(status.action)} disabled={status.action === "save" && changes.length === 0}>
                Retry
              </button>
            </div>
          ) : null}
        </form>
      )}
    </details>
  );
}
