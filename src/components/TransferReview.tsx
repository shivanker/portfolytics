"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import type { TransferLeg, TransferLinkStatus, TransferLinkView, TransferSection, TransferSuggestionView } from "@/lib/ledger/transfer-section";
import { formatExactAmount, formatLocalDate, plural } from "@/lib/ui/format";

type Body = { approve?: Array<{ outTransactionId: string; inTransactionId: string }>; dismiss?: Array<{ outTransactionId: string; inTransactionId: string }>; unlink?: string[] };

/** The route takes at most this many decisions of each kind in one request (`MAX_TRANSFER_DECISIONS_PER_REQUEST`). */
export const MAX_SELECTED_TRANSFERS = 100;

/** What `POST /api/transfers` answers after recording. */
type Recorded = { afterChange?: { valuation?: { status?: string } } };

/** What to tell the user once decisions are recorded, from the rebuild's status. */
export function recordedNotice(body: Recorded): string | null {
  const status = body.afterChange?.valuation?.status;
  if (status === "BUILT" || status === "SKIPPED_UNCHANGED") return null;
  if (status === "BUSY") return "Recorded. The valuation is being rebuilt; the figures will include this once it finishes.";
  return "Recorded, but the valuation could not be rebuilt; the figures do not include this yet. Use Update now on the trust strip to try again.";
}

const STATUS_TEXT: Record<Exclude<TransferLinkStatus, "NOT_APPLIED">, { text: string; tone: string }> = {
  APPLIED: { text: "Applied", tone: "text-emerald-800" },
  PENDING: { text: "Recorded, valuation pending", tone: "text-slate-700" },
  UNAVAILABLE: { text: "Recorded; the valuation is unavailable", tone: "text-slate-700" }
};

const keyOf = (s: Pick<TransferSuggestionView, "outTransactionId" | "inTransactionId">) => `${s.outTransactionId}>${s.inTransactionId}`;
const pairOf = (s: TransferSuggestionView) => ({ outTransactionId: s.outTransactionId, inTransactionId: s.inTransactionId });

/**
 * One leg's money: the cash it settled (what the two ends must agree on), and what the row
 * states when that differs (a broker converted it at its own rate). A row that is gone shows
 * what it stated.
 */
function LegAmount({ leg, direction }: { leg: TransferLeg; direction: "out" | "in" }) {
  const shown = leg.settled ?? { amount: leg.amount, currency: leg.currency };
  const stated = leg.settled !== null && (leg.settled.amount !== leg.amount || leg.settled.currency !== leg.currency);
  return (
    <span className="block">
      {formatExactAmount(shown.amount, shown.currency)} {direction}
      {stated ? <span className="block text-xs text-slate-600">stated as {formatExactAmount(leg.amount, leg.currency)}</span> : null}
    </span>
  );
}

/** The amount: one figure when both rows settled the same cash, otherwise each leg's own. */
function Amount({ row }: { row: Pick<TransferLinkView, "out" | "in" | "amount" | "currency"> }) {
  if (row.amount !== null && row.currency !== null) return <>{formatExactAmount(row.amount, row.currency)}</>;
  return (
    <>
      <LegAmount direction="out" leg={row.out} />
      <LegAmount direction="in" leg={row.in} />
    </>
  );
}

function Legs({ row }: { row: Pick<TransferSuggestionView, "out" | "in"> }) {
  return (
    <>
      <td className="px-5 py-3">
        {formatLocalDate(row.out.date)}
        <span className="block text-xs text-slate-600">from {row.out.account}</span>
      </td>
      <td className="px-5 py-3">
        {formatLocalDate(row.in.date)}
        <span className="block text-xs text-slate-600">into {row.in.account}</span>
      </td>
    </>
  );
}

/**
 * Review of transfers between the user's own accounts: suggested pairs to approve or dismiss
 * (several at once: one request, one rebuild), recorded links to unlink, and links that are
 * recorded but not applied with the reason.
 */
export function TransferReview({ section }: { section: TransferSection }) {
  const router = useRouter();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Rows already taken by a selected suggestion: a row is an end of one transfer only.
  const takenRows = useMemo(() => {
    const rows = new Set<string>();
    for (const s of section.suggestions) if (selected.has(keyOf(s))) rows.add(s.outTransactionId).add(s.inTransactionId);
    return rows;
  }, [section.suggestions, selected]);

  async function send(body: Body) {
    setWorking(true);
    setError(null);
    setNotice(null);
    try {
      const response = await fetch("/api/transfers", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
      if (!response.ok) {
        const json = (await response.json().catch(() => ({}))) as { error?: string };
        setError(json.error ?? "Could not record the transfers.");
        return;
      }
      setNotice(recordedNotice((await response.json().catch(() => ({}))) as Recorded));
      setSelected(new Set());
      router.refresh();
    } finally {
      setWorking(false);
    }
  }

  const chosen = section.suggestions.filter((s) => selected.has(keyOf(s)));
  const full = chosen.length >= MAX_SELECTED_TRANSFERS;
  const toggle = (s: TransferSuggestionView) =>
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(keyOf(s))) next.delete(keyOf(s));
      else next.add(keyOf(s));
      return next;
    });

  return (
    <section className="mt-6 rounded-lg border border-line bg-panel" id="transfers" aria-labelledby="transfers-heading">
      <div className="border-b border-line px-5 py-4">
        <h2 className="text-lg font-semibold" id="transfers-heading">
          Transfers between your accounts
        </h2>
        <p className="mt-1 text-sm text-slate-600">
          A withdrawal from one of your accounts and a deposit of the same amount into another, a few days apart, may be one movement of money. An approved transfer is not counted as money in or out when both accounts are shown together. Your ledger rows are never changed.
        </p>
      </div>

      {error ? (
        <p className="mx-5 mt-4 rounded bg-red-50 p-3 text-sm text-red-800" role="alert">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p className="mx-5 mt-4 rounded bg-amber-50 p-3 text-sm text-amber-900" role="status">
          {notice}
        </p>
      ) : null}

      <div className="px-5 pt-4">
        <h3 className="font-medium">To review</h3>
        {section.suggestions.length === 0 ? <p className="py-3 text-sm text-slate-600">No possible transfers to review.</p> : null}
      </div>
      {section.suggestions.length > 0 ? (
        <>
          <table className="mt-2 min-w-full text-left text-sm">
            <thead className="bg-paper text-slate-600">
              <tr>
                <th className="px-5 py-3">
                  <span className="sr-only">Select</span>
                </th>
                <th className="px-5 py-3">Left</th>
                <th className="px-5 py-3">Arrived</th>
                <th className="px-5 py-3">Amount</th>
                <th className="px-5 py-3">
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {section.suggestions.map((s) => {
                const isSelected = selected.has(keyOf(s));
                const blocked = !isSelected && (full || takenRows.has(s.outTransactionId) || takenRows.has(s.inTransactionId));
                return (
                  <tr className="border-t border-line" key={keyOf(s)}>
                    <td className="px-5 py-3">
                      <input
                        aria-label={`Select ${formatExactAmount(s.amount, s.currency)} from ${s.out.account} to ${s.in.account}`}
                        checked={isSelected}
                        disabled={working || blocked}
                        onChange={() => toggle(s)}
                        type="checkbox"
                      />
                    </td>
                    <Legs row={s} />
                    <td className="px-5 py-3">
                      {formatExactAmount(s.amount, s.currency)}
                      {s.alternatives > 0 ? <span className="block text-xs text-amber-800">{plural(s.alternatives, "other possible match", "other possible matches")}</span> : null}
                    </td>
                    <td className="px-5 py-3">
                      <span className="flex flex-wrap gap-2">
                        <button className="focus-ring rounded bg-teal px-2 py-1 text-xs font-medium text-white disabled:opacity-60" disabled={working} onClick={() => send({ approve: [pairOf(s)] })} type="button">
                          Approve
                        </button>
                        <button className="focus-ring rounded border border-line px-2 py-1 text-xs disabled:opacity-60" disabled={working} onClick={() => send({ dismiss: [pairOf(s)] })} type="button">
                          Not a transfer
                        </button>
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div className="flex flex-wrap items-center gap-3 px-5 py-4">
            <button className="focus-ring rounded bg-teal px-3 py-2 text-sm font-medium text-white disabled:opacity-60" disabled={working || chosen.length === 0} onClick={() => send({ approve: chosen.map(pairOf) })} type="button">
              Approve selected ({chosen.length})
            </button>
            <button className="focus-ring rounded border border-line px-3 py-2 text-sm disabled:opacity-60" disabled={working || chosen.length === 0} onClick={() => send({ dismiss: chosen.map(pairOf) })} type="button">
              Selected are not transfers
            </button>
            {full ? <span className="text-xs text-slate-600">At most {MAX_SELECTED_TRANSFERS} at a time.</span> : null}
            {section.suggestionCount > section.suggestions.length ? (
              <span className="text-xs text-slate-600">Showing the first {section.suggestions.length} of {section.suggestionCount}.</span>
            ) : null}
          </div>
        </>
      ) : null}

      <div className="border-t border-line px-5 pt-4">
        <h3 className="font-medium">Recorded transfers</h3>
        {section.links.length === 0 ? <p className="py-3 text-sm text-slate-600">None recorded.</p> : null}
        {section.notApplied > 0 ? (
          <p className="mt-1 text-sm text-amber-800">{plural(section.notApplied, "recorded transfer is", "recorded transfers are")} not applied; each counts as money out and in again until it is fixed or unlinked.</p>
        ) : null}
        {section.pending > 0 ? (
          <p className="mt-1 text-sm text-slate-700">{plural(section.pending, "recorded transfer is", "recorded transfers are")} not in the figures yet; they will be once the valuation is rebuilt.</p>
        ) : null}
      </div>
      {section.links.length > 0 ? (
        <table className="mt-2 min-w-full text-left text-sm">
          <thead className="bg-paper text-slate-600">
            <tr>
              <th className="px-5 py-3">Left</th>
              <th className="px-5 py-3">Arrived</th>
              <th className="px-5 py-3">Amount</th>
              <th className="px-5 py-3">Status</th>
              <th className="px-5 py-3">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {section.links.map((link: TransferLinkView) => (
              <tr className="border-t border-line" key={link.id}>
                <Legs row={link} />
                <td className="px-5 py-3">
                  <Amount row={link} />
                </td>
                <td className="px-5 py-3">
                  {link.status === "NOT_APPLIED" ? (
                    <span className="text-amber-800">Not applied: {link.problem}</span>
                  ) : (
                    <span className={STATUS_TEXT[link.status].tone}>{STATUS_TEXT[link.status].text}</span>
                  )}
                </td>
                <td className="px-5 py-3">
                  <button className="focus-ring rounded border border-line px-2 py-1 text-xs disabled:opacity-60" disabled={working} onClick={() => send({ unlink: [link.id] })} type="button">
                    Unlink
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      {section.linkCount > section.links.length ? <p className="px-5 pt-2 text-xs text-slate-600">Showing {section.links.length} of {section.linkCount}.</p> : null}
      {section.dismissed > 0 ? <p className="px-5 pt-2 text-xs text-slate-600">{plural(section.dismissed, "pair", "pairs")} marked as not a transfer.</p> : null}
      <div className="pb-4" />
    </section>
  );
}
