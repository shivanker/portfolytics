/**
 * Client calls for the classification editor (TECH_PLAN 7.4, built by WP3):
 *
 * - `PUT /api/analytics/classifications/[instrumentToken]` with a partial classification body
 *   (`{ assetClass?, sector?, region? }`, taxonomy values) upserts this user's override.
 * - `DELETE /api/analytics/classifications/[instrumentToken]` clears it.
 *
 * The override version (`overrideUpdatedAt`) travels as a standard conditional header so a
 * route that ignores it still works: `If-Match: "<overrideUpdatedAt>"` when an override
 * exists, `If-None-Match: *` when none does. 409 or 412 means someone changed it first.
 * Failures come back as a message the editor can show; nothing here throws.
 */
import type { ClassificationEditorRow, Instant } from "@/lib/analytics/types";

export type EditableField = "assetClass" | "sector" | "region";
export const EDITABLE_FIELDS: ReadonlyArray<{ field: EditableField; label: string }> = [
  { field: "assetClass", label: "Asset class" },
  { field: "sector", label: "Sector" },
  { field: "region", label: "Region" }
];

export type ClassificationDraft = Record<EditableField, string>;

export type MutationResult =
  | { ok: true; updatedAt: Instant | null }
  | { ok: false; conflict: boolean; message: string };

/** The route for one instrument, by the user's instrument token (never the catalogue id). */
export function classificationUrl(instrumentToken: string): string {
  return `/api/analytics/classifications/${encodeURIComponent(instrumentToken)}`;
}

function versionHeaders(version: Instant | null): Record<string, string> {
  return version ? { "If-Match": `"${version}"` } : { "If-None-Match": "*" };
}

async function errorMessage(response: Response): Promise<string | null> {
  try {
    const body = (await response.json()) as { error?: unknown };
    return typeof body.error === "string" && body.error.trim() ? body.error : null;
  } catch {
    return null;
  }
}

export async function describeFailure(response: Response): Promise<MutationResult> {
  if (response.status === 409 || response.status === 412) {
    return { ok: false, conflict: true, message: "This classification was changed elsewhere since the page loaded. The latest values are now shown as Current and your changes are kept: review them and save again." };
  }
  if (response.status === 404) {
    return { ok: false, conflict: false, message: "Classification editing isn’t available on this server yet, or this instrument is no longer in your ledger." };
  }
  if (response.status === 401) return { ok: false, conflict: false, message: "Your session has ended. Sign in again, then retry." };
  const message = await errorMessage(response);
  if (response.status >= 400 && response.status < 500 && message) return { ok: false, conflict: false, message };
  return { ok: false, conflict: false, message: "Couldn’t save the classification. Your changes are kept; try again." };
}

const NETWORK_FAILURE: MutationResult = { ok: false, conflict: false, message: "Couldn’t reach Portfolytics. Check your connection; your changes are kept." };

async function updatedAtOf(response: Response): Promise<Instant | null> {
  try {
    const body = (await response.json()) as { overrideUpdatedAt?: unknown; updatedAt?: unknown };
    const value = body.overrideUpdatedAt ?? body.updatedAt;
    return typeof value === "string" ? value : null;
  } catch {
    return null;
  }
}

export async function saveClassification(
  instrumentId: string,
  body: Partial<ClassificationDraft>,
  version: Instant | null,
  fetchImpl: typeof fetch = fetch
): Promise<MutationResult> {
  let response: Response;
  try {
    response = await fetchImpl(classificationUrl(instrumentId), {
      method: "PUT",
      headers: { "Content-Type": "application/json", ...versionHeaders(version) },
      // The route checks `expectedUpdatedAt` (null: no override yet) and answers 409 when stale.
      body: JSON.stringify({ ...body, expectedUpdatedAt: version })
    });
  } catch {
    return NETWORK_FAILURE;
  }
  if (!response.ok) return describeFailure(response);
  return { ok: true, updatedAt: await updatedAtOf(response) };
}

export async function clearClassification(instrumentId: string, version: Instant | null, fetchImpl: typeof fetch = fetch): Promise<MutationResult> {
  let response: Response;
  try {
    response = await fetchImpl(classificationUrl(instrumentId), { method: "DELETE", headers: versionHeaders(version) });
  } catch {
    return NETWORK_FAILURE;
  }
  if (!response.ok) return describeFailure(response);
  return { ok: true, updatedAt: null };
}

/** The effective values the form starts from. */
export function effectiveDraft(row: Pick<ClassificationEditorRow, "resolved">): ClassificationDraft {
  return { assetClass: row.resolved.assetClass.value, sector: row.resolved.sector.value, region: row.resolved.region.value };
}

/** The values that apply with the override cleared ("Use supplied classification"). */
export function suppliedDraft(row: Pick<ClassificationEditorRow, "supplied">): ClassificationDraft {
  return { assetClass: row.supplied.assetClass.value, sector: row.supplied.sector.value, region: row.supplied.region.value };
}

/** Fields whose draft differs from the effective value: the PUT body (changed fields only). */
export function changedFields(row: Pick<ClassificationEditorRow, "resolved">, draft: ClassificationDraft): Partial<ClassificationDraft> {
  const base = effectiveDraft(row);
  const out: Partial<ClassificationDraft> = {};
  for (const { field } of EDITABLE_FIELDS) if (draft[field] !== base[field]) out[field] = draft[field];
  return out;
}

/** Draft values must come from the option lists (the selects only offer those). */
export function invalidFields(draft: ClassificationDraft, options: Record<EditableField, ReadonlyArray<{ value: string }>>): EditableField[] {
  return EDITABLE_FIELDS.filter(({ field }) => !options[field].some((o) => o.value === draft[field])).map(({ field }) => field);
}
