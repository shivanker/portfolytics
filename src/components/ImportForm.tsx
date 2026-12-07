"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { TransferNotice } from "@/components/analytics/shared/TransferNotice";
import { PostImportListings } from "@/components/listings/PostImportListings";
import type { StatementPreview } from "@/lib/import/statements";
import { MAX_COMPRESSED_BYTES, MAX_INFLATED_BYTES } from "@/lib/import/limits";
import { plural } from "@/lib/ui/format";

type PrepareResponse = {
  status: "WORKING" | "DONE" | "DISABLED";
  instrumentsPending: number;
  listingsPending: number;
};

/**
 * How long the form keeps preparing market data after a commit (WP32 phase 1): no prepare call
 * starts after it, and the form stops waiting for the call in flight at it (that call still
 * finishes on the server and its work stays stored). A call is normally a few seconds. Whatever is
 * left is prepared when the user opens a page that runs WP30's on-open preparation (an analytics
 * page, or Instrument prices while instruments are pending), a few steps a visit.
 */
export const PREPARE_MAX_MS = 5 * 60_000;
const MB = 1024 * 1024;

export type ImportAccountOption = { id: string; name: string; institutionSlug: string; institution: string; currency: string | null };
export type ImportInstitutionOption = { slug: string; name: string };

const FORMAT_CHOICES = [
  { id: "", label: "Detect from the file" },
  { id: "trading212-csv", label: "Trading 212 history export" },
  { id: "ibkr-activity-statement", label: "Interactive Brokers activity statement" },
  { id: "generic-csv", label: "Generic transactions CSV" }
];

/**
 * Zones an Interactive Brokers statement's times may be written in. The statement does not name
 * its zone; Interactive Brokers writes US Eastern unless the account is set otherwise.
 */
const STATEMENT_TIME_ZONES = [
  ["America/New_York", "US Eastern (Interactive Brokers' default)"],
  ["Europe/London", "UK (London)"],
  ["Europe/Zurich", "Central Europe (Zurich)"],
  ["America/Chicago", "US Central (Chicago)"],
  ["Asia/Hong_Kong", "Hong Kong"],
  ["Asia/Tokyo", "Japan (Tokyo)"],
  ["Australia/Sydney", "Australia (Sydney)"],
  ["UTC", "UTC"]
] as const;

const ACCOUNT_TYPES = [
  ["ISA", "ISA"],
  ["GIA", "General investment account"],
  ["PENSION", "Pension"],
  ["EQUITY_COMP", "Equity compensation"],
  ["OTHER", "Other"]
] as const;

/**
 * Gzips the file in the browser (the hosting platform refuses request bodies above 4.5 MB). The
 * server checks both sizes again and refuses anything larger; these checks only save a pointless
 * upload.
 */
async function compress(file: File): Promise<Blob> {
  if (typeof CompressionStream === "undefined") throw new Error("This browser cannot compress files. Use a current version of Chrome, Edge, Firefox, or Safari.");
  const stream = file.stream().pipeThrough(new CompressionStream("gzip"));
  return new Response(stream).blob();
}

type CommitResult = {
  insertedCount: number;
  duplicateCount: number;
  conflictCount: number;
  evidence: { stored: number; duplicate: number; conflict: number };
  transfersToReview: number;
  /** The user's instruments still without a market listing at commit (`afterCommit.marketData`); 0 when market data is off or the count failed. */
  instrumentsPending: number;
};

/** `afterCommit.marketData.instrumentsPending` of the commit's answer, when it is a count. */
function pendingAtCommit(json: unknown): number {
  const marketData = (json as { afterCommit?: { marketData?: { status?: unknown; instrumentsPending?: unknown } | null } } | null)?.afterCommit?.marketData;
  const count = marketData?.instrumentsPending;
  return marketData?.status === "ON_NEXT_VISIT" && typeof count === "number" && Number.isInteger(count) && count > 0 ? count : 0;
}

/** The sentence under the commit message while instruments are pending (docs/PLAN.md WP32 phase 1 "Form"). */
export function leaveSentence(instrumentsPending: number): string {
  return `Your rows are saved. You can leave this page: the search for market prices for ${plural(instrumentsPending, "new instrument")} carries on when you open Overview or Instrument prices, or now if you stay.`;
}

export function ImportForm({ accounts, institutions, baseCurrency }: { accounts: ImportAccountOption[]; institutions: ImportInstitutionOption[]; baseCurrency: string }) {
  const router = useRouter();
  const [preview, setPreview] = useState<StatementPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState<string | null>(null);
  const [preparing, setPreparing] = useState<string | null>(null);
  const [accountMode, setAccountMode] = useState<"existing" | "new">(accounts.length ? "existing" : "new");
  const [acknowledged, setAcknowledged] = useState(false);
  const [committed, setCommitted] = useState<CommitResult | null>(null);
  /** The committed batch whose instruments the post-import step summarises, once market data is prepared. */
  const [listingsBatch, setListingsBatch] = useState<string | null>(null);
  /** The prepare loop ended with instruments still pending (its time bound, a rate limit, a failed call). */
  const [leftPending, setLeftPending] = useState(false);
  const [file, setFile] = useState<File | null>(null);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setPreview(null);
    setCommitted(null);
    setListingsBatch(null);
    setAcknowledged(false);
    const form = new FormData(event.currentTarget);
    if (!file || file.size === 0) {
      setError("Choose a file to upload.");
      return;
    }
    if (file.size > MAX_INFLATED_BYTES) {
      setError(`The file is larger than ${MAX_INFLATED_BYTES / MB} MB. Export a shorter period and upload each file separately.`);
      return;
    }
    setLoading("Compressing...");
    try {
      const gz = await compress(file);
      if (gz.size > MAX_COMPRESSED_BYTES) {
        setError(`Even compressed, the file is larger than ${MAX_COMPRESSED_BYTES / MB} MB. Export a shorter period and upload each file separately.`);
        return;
      }
      const body = new FormData();
      body.set("file", gz, "upload.gz");
      body.set("fileName", file.name);
      for (const name of ["format", "accountMode", "accountId", "institutionSlug", "accountName", "accountCurrency", "accountType", "accountNumber", "identifiedAccountType", "timeZone"]) {
        const value = form.get(name);
        if (typeof value === "string" && value !== "") body.set(name, value);
      }
      setLoading("Checking...");
      const response = await fetch("/api/imports/preview", { method: "POST", body });
      const json = await response.json();
      if (!response.ok) {
        setError(json.error ?? "The preview failed.");
        return;
      }
      setPreview(json as StatementPreview);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "The upload failed.");
    } finally {
      setLoading(null);
    }
  }

  async function commit() {
    if (!preview) return;
    const batchId = preview.id;
    setLoading("Committing...");
    setListingsBatch(null);
    setError(null);
    try {
      const response = await fetch(`/api/imports/${preview.id}/commit`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ acceptSelfCheckFailure: acknowledged })
      });
      const json = await response.json();
      if (!response.ok) {
        setError(json.error ?? "The commit failed.");
        return;
      }
      const evidence = { stored: json.evidence?.stored ?? 0, duplicate: json.evidence?.duplicate ?? 0, conflict: json.evidence?.conflict ?? 0 };
      const transfersToReview = typeof json.transfersToReview === "number" ? json.transfersToReview : 0;
      const instrumentsPending = pendingAtCommit(json);
      setCommitted({ insertedCount: json.insertedCount, duplicateCount: json.duplicateCount, conflictCount: json.conflictCount, evidence, transfersToReview, instrumentsPending });
      setPreview(null);
      setLeftPending(await prepareMarketData(instrumentsPending));
      setListingsBatch(batchId);
      router.refresh();
    } finally {
      setLoading(null);
    }
  }

  /**
   * Finds market listings and price history for the newly imported instruments in short calls,
   * then rebuilds the valuation, for at most `PREPARE_MAX_MS`. The import already stands;
   * valuation uses trade-price estimates for anything still without closes, so a failure here is
   * not an error: a later analytics or Instrument prices visit prepares what is left. Answers whether instruments
   * were still pending when it ended, by the last answer it read (else the commit's count).
   */
  async function prepareMarketData(pendingBefore: number): Promise<boolean> {
    setPreparing("Preparing market data...");
    const started = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PREPARE_MAX_MS);
    let pending = pendingBefore;
    try {
      while (Date.now() - started < PREPARE_MAX_MS) {
        const response = await fetch("/api/market-data/prepare", { method: "POST", signal: controller.signal });
        if (!response.ok) break;
        const body = (await response.json()) as PrepareResponse;
        pending = body.status === "DISABLED" ? 0 : body.instrumentsPending;
        if (body.status !== "WORKING") break;
        setPreparing(`Preparing market data: ${body.instrumentsPending} instruments to look up, ${body.listingsPending} price histories to fetch...`);
      }
    } catch {
      // A failed call, or the time bound reached during one: a later analytics or Instrument prices visit goes on.
    } finally {
      clearTimeout(timer);
      setPreparing(null);
    }
    return pending > 0;
  }

  const selfCheckFailed = preview?.selfCheck?.passed === false;
  const canCommit = Boolean(preview) && preview!.counts.invalid === 0 && (!selfCheckFailed || acknowledged) && !loading;

  return (
    <div className="rounded-lg border border-line bg-panel p-5">
      <h2 className="text-lg font-semibold">Upload a statement</h2>
      <p className="mt-1 text-sm text-muted">
        The file is compressed in your browser, stored exactly as uploaded (encrypted with your key), and checked before anything reaches your ledger.
      </p>
      <form className="mt-5 grid gap-4 md:grid-cols-2" onSubmit={submit}>
        <label className="text-sm font-medium md:col-span-2">
          File
          <input
            className="mt-1 w-full rounded border border-line p-2"
            name="statement"
            type="file"
            accept=".csv,text/csv"
            required
            onChange={(event) => setFile(event.currentTarget.files?.[0] ?? null)}
          />
        </label>
        <label className="text-sm font-medium">
          Format
          <select className="mt-1 w-full rounded border-line" name="format" defaultValue="">
            {FORMAT_CHOICES.map((choice) => (
              <option key={choice.id} value={choice.id}>
                {choice.label}
              </option>
            ))}
          </select>
        </label>
        <label className="text-sm font-medium">
          Wrapper for a new account the file names
          <select className="mt-1 w-full rounded border-line" name="identifiedAccountType" defaultValue="">
            <option value="">Not set</option>
            {ACCOUNT_TYPES.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          <span className="mt-1 block text-xs font-normal text-muted">Used only when the file names its own account (Interactive Brokers) and that account is new.</span>
        </label>
        <label className="text-sm font-medium md:col-span-2">
          Time zone of an Interactive Brokers statement
          <select className="mt-1 w-full rounded border-line" name="timeZone" defaultValue="America/New_York">
            {STATEMENT_TIME_ZONES.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          <span className="mt-1 block text-xs font-normal text-muted">
            The statement writes trade times without naming a zone. Interactive Brokers uses US Eastern unless your account is set to another zone; a wrong zone can move a trade to the next or previous day. Other formats ignore this.
          </span>
        </label>

        <fieldset className="rounded border border-line p-4 md:col-span-2">
          <legend className="px-1 text-sm font-medium">Account (for files that do not name their account)</legend>
          <div className="flex flex-wrap gap-4 text-sm">
            <label className="flex items-center gap-2">
              <input type="radio" name="accountMode" value="existing" checked={accountMode === "existing"} onChange={() => setAccountMode("existing")} disabled={accounts.length === 0} />
              An account I already have
            </label>
            <label className="flex items-center gap-2">
              <input type="radio" name="accountMode" value="new" checked={accountMode === "new"} onChange={() => setAccountMode("new")} />
              A new account
            </label>
          </div>
          {accountMode === "existing" ? (
            <label className="mt-3 block text-sm font-medium">
              Account
              <select className="mt-1 w-full rounded border-line" name="accountId" defaultValue={accounts[0]?.id}>
                {accounts.map((account) => (
                  <option key={account.id} value={account.id}>
                    {account.name} ({account.institution}{account.currency ? `, ${account.currency}` : ""})
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <div className="mt-3 grid gap-4 md:grid-cols-2">
              <label className="text-sm font-medium">
                Broker
                <select className="mt-1 w-full rounded border-line" name="institutionSlug" defaultValue="trading212">
                  {institutions.map((institution) => (
                    <option key={institution.slug} value={institution.slug}>
                      {institution.name}
                    </option>
                  ))}
                </select>
                <span className="mt-1 block text-xs font-normal text-muted">A Trading 212 export always goes to a Trading 212 account.</span>
              </label>
              <label className="text-sm font-medium">
                Account name
                <input className="mt-1 w-full rounded border-line" name="accountName" />
              </label>
              <label className="text-sm font-medium">
                Wrapper
                <select className="mt-1 w-full rounded border-line" name="accountType" defaultValue="ISA">
                  {ACCOUNT_TYPES.map(([value, label]) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="text-sm font-medium">
                Currency
                <input className="mt-1 w-full rounded border-line" name="accountCurrency" defaultValue={baseCurrency} maxLength={3} />
              </label>
              <label className="text-sm font-medium md:col-span-2">
                Account number (optional)
                <input className="mt-1 w-full rounded border-line" name="accountNumber" placeholder="The broker's account number, if you know it" />
                <span className="mt-1 block text-xs font-normal text-muted">With a number, a later upload with the same number finds this account again. Without one, choose the account by name next time.</span>
              </label>
            </div>
          )}
        </fieldset>

        <div className="md:col-span-2">
          <button className="focus-ring rounded bg-teal px-4 py-2 font-medium text-white disabled:opacity-60" disabled={Boolean(loading)} type="submit">
            {loading && !preview ? loading : "Preview import"}
          </button>
        </div>
      </form>

      {error ? (
        <p className="mt-4 rounded bg-red-50 p-3 text-sm text-red-700" role="alert">
          {error}
        </p>
      ) : null}
      {preparing ? (
        <p className="mt-4 rounded bg-paper p-3 text-sm text-ink" role="status">
          {preparing}
        </p>
      ) : null}
      {committed ? (
        <p className="mt-4 rounded bg-emerald-50 p-3 text-sm text-emerald-900" role="status">
          Committed: {committed.insertedCount} new rows added, {committed.duplicateCount} already in the ledger, {committed.conflictCount} conflicts left for review.
          {committed.evidence.stored + committed.evidence.duplicate + committed.evidence.conflict > 0
            ? ` Broker evidence: ${committed.evidence.stored} stored, ${committed.evidence.duplicate} already stored, ${committed.evidence.conflict} differing from stored evidence (not replaced).`
            : ""}
        </p>
      ) : null}
      {committed && committed.instrumentsPending > 0 && !listingsBatch ? (
        <p className="mt-2 text-sm text-ink" role="status" data-testid="import-leave-note">
          {leaveSentence(committed.instrumentsPending)}
        </p>
      ) : null}
      {committed ? <TransferNotice count={committed.transfersToReview} className="mt-2" /> : null}
      {committed && listingsBatch ? <PostImportListings key={listingsBatch} batchId={listingsBatch} leftPending={leftPending} className="mt-2" /> : null}

      {preview ? <PreviewPanel preview={preview} /> : null}
      {preview ? (
        <div className="mt-4 rounded border border-line bg-paper p-4">
          {selfCheckFailed ? (
            <label className="mb-3 flex items-start gap-2 text-sm">
              <input type="checkbox" checked={acknowledged} onChange={(event) => setAcknowledged(event.target.checked)} className="mt-1" />
              <span>I have read which of the statement&apos;s own figures its rows do not reproduce, and I want to commit anyway. Nothing will be adjusted to make them agree.</span>
            </label>
          ) : null}
          {preview.counts.invalid > 0 ? <p className="mb-3 text-sm text-red-700">Rows marked invalid must be fixed in the file before it can be committed.</p> : null}
          <button className="focus-ring rounded bg-ink px-4 py-2 font-medium text-white disabled:opacity-60" disabled={!canCommit} onClick={commit} type="button">
            {loading && preview ? loading : `Commit ${preview.counts.new} new ${preview.counts.new === 1 ? "row" : "rows"}`}
          </button>
        </div>
      ) : null}
    </div>
  );
}

const DISPOSITION_LABEL: Record<string, string> = { NEW: "New", DUPLICATE: "Already in ledger", CONFLICT: "Conflict", INVALID: "Invalid", STORED: "Stored" };

function PreviewPanel({ preview }: { preview: StatementPreview }) {
  const figures = preview.selfCheck ? [...preview.selfCheck.figures].sort((a, b) => Number(a.ok) - Number(b.ok)) : [];
  return (
    <div className="mt-5 space-y-5 rounded border border-line bg-paper p-4 text-sm" data-testid="import-preview">
      <div>
        <h3 className="text-base font-semibold">{preview.format.label}</h3>
        <p className="text-muted">
          {preview.fileName}
          {preview.period ? ` · ${preview.period.from} to ${preview.period.to}` : ""} · {preview.format.reason}
        </p>
        {preview.timeZone ? <p className="text-muted">Times read in {preview.timeZone}.</p> : null}
      </div>

      <ul className="space-y-1">
        {preview.accounts.map((account) => (
          <li key={`${account.name}-${account.accountId ?? "new"}`}>
            <span className="font-medium">{account.name}</span> · {account.institution}
            {account.currency ? ` · ${account.currency}` : ""}
            {account.accountType ? ` · ${account.accountType}` : ""} ·{" "}
            <span className={account.status === "new" ? "text-gold" : "text-teal"}>{account.status === "new" ? "new account, created at commit" : "existing account"}</span>
          </li>
        ))}
      </ul>

      {preview.warnings.length ? (
        <ul className="space-y-2 rounded bg-amber-50 p-3 text-amber-900" role="alert">
          {preview.warnings.map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
      ) : null}

      <dl className="grid grid-cols-3 gap-3 md:grid-cols-6">
        {(
          [
            ["Rows", preview.counts.rows],
            ["New", preview.counts.new],
            ["Already in ledger", preview.counts.duplicate],
            ["Conflicts", preview.counts.conflict],
            ["Invalid", preview.counts.invalid],
            ["Held out", preview.counts.heldOut]
          ] as const
        ).map(([label, value]) => (
          <div key={label}>
            <dt className="text-muted">{label}</dt>
            <dd className="text-lg font-semibold tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>

      {preview.selfCheck ? (
        <section>
          <h4 className="font-semibold">The statement&apos;s own check</h4>
          {preview.selfCheck.passed ? (
            <p className="mt-1 rounded bg-emerald-50 p-2 text-emerald-900">The rows to be imported reproduce every ending cash balance and position the statement states.</p>
          ) : (
            <p className="mt-1 rounded bg-red-50 p-2 text-red-800" role="alert">
              The rows to be imported do not reproduce the statement&apos;s own totals. The figures that disagree are listed first. Nothing is adjusted to make them agree.
            </p>
          )}
          <div className="mt-2 overflow-x-auto">
            <table className="min-w-full text-left">
              <thead className="text-muted">
                <tr>
                  <th className="py-1 pr-4">Account</th>
                  <th className="py-1 pr-4">Figure</th>
                  <th className="py-1 pr-4 text-right">Opening</th>
                  <th className="py-1 pr-4 text-right">Rows give</th>
                  <th className="py-1 pr-4 text-right">Statement says</th>
                  <th className="py-1 pr-4 text-right">Difference</th>
                  <th className="py-1">Result</th>
                </tr>
              </thead>
              <tbody className="tabular-nums">
                {figures.map((figure) => (
                  <tr key={`${figure.kind}-${figure.account}-${figure.label}`} className={figure.ok ? "" : "bg-red-50 text-red-800"}>
                    <td className="py-1 pr-4">{figure.account}</td>
                    <td className="py-1 pr-4">{figure.kind === "cash" ? `${figure.label} cash` : `${figure.label} quantity`}</td>
                    <td className="py-1 pr-4 text-right">{figure.opening}</td>
                    <td className="py-1 pr-4 text-right">{figure.computed}</td>
                    <td className="py-1 pr-4 text-right">{figure.reported}</td>
                    <td className="py-1 pr-4 text-right">{figure.difference}</td>
                    <td className="py-1">{figure.ok ? "agrees" : "DISAGREES"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {preview.selfCheck.problems.length ? (
            <ul className="mt-2 list-disc pl-5 text-red-800">
              {preview.selfCheck.problems.map((problem) => (
                <li key={problem}>{problem}</li>
              ))}
            </ul>
          ) : null}
        </section>
      ) : (
        <p className="text-muted">This file states no balances, so there is no self-check: compare the result with your broker yourself, or upload a statement that states its ending positions.</p>
      )}

      {preview.evidence.length ? (
        <section>
          <h4 className="font-semibold">Broker evidence in the file</h4>
          <p className="text-muted">Stored with the import and used by Reconciliation. It never changes the ledger.</p>
          <ul className="mt-1 space-y-1">
            {preview.evidence.map((ev) => (
              <li key={`${ev.account}-${ev.asOf}`}>
                {ev.account}, as of {ev.asOf.slice(0, 10)}: {ev.positions === null ? "positions not complete" : `${ev.positions} positions`},{" "}
                {ev.cash === null ? "no cash" : ev.cash.map((line) => `${line.balance} ${line.currency}`).join(", ")} · {DISPOSITION_LABEL[ev.disposition] ?? ev.disposition}
                {ev.reason ? ` (${ev.reason})` : ""}
                {ev.note ? <span className="block text-muted">{ev.note}</span> : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {preview.heldOut.length ? (
        <section>
          <h4 className="font-semibold">Held out ({preview.counts.heldOut})</h4>
          <p className="text-muted">These rows are not imported. They are recorded with the import so nothing is lost.</p>
          <div className="mt-2 overflow-x-auto">
            <table className="min-w-full text-left">
              <thead className="text-muted">
                <tr>
                  <th className="py-1 pr-4">Where</th>
                  <th className="py-1 pr-4">Why</th>
                  <th className="py-1">Row</th>
                </tr>
              </thead>
              <tbody>
                {preview.heldOut.map((row, index) => (
                  <tr key={`${row.location}-${index}`} className="align-top">
                    <td className="py-1 pr-4 whitespace-nowrap">{row.location}</td>
                    <td className="py-1 pr-4">{row.reason}</td>
                    <td className="py-1 font-mono text-xs">{row.text}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {preview.rows.length ? (
        <section>
          <h4 className="font-semibold">
            Rows{preview.rows.length < preview.counts.rows ? ` (${preview.rows.length} of ${preview.counts.rows} shown: conflicts and invalid rows first)` : ""}
          </h4>
          <div className="mt-2 max-h-96 overflow-auto">
            <table className="min-w-full text-left">
              <thead className="sticky top-0 bg-paper text-muted">
                <tr>
                  <th className="py-1 pr-3">#</th>
                  <th className="py-1 pr-3">Status</th>
                  <th className="py-1 pr-3">Date</th>
                  <th className="py-1 pr-3">Type</th>
                  <th className="py-1 pr-3">Instrument</th>
                  <th className="py-1 pr-3 text-right">Quantity</th>
                  <th className="py-1 pr-3 text-right">Amount</th>
                  <th className="py-1">Details</th>
                </tr>
              </thead>
              <tbody className="tabular-nums">
                {preview.rows.map((row) => (
                  <tr key={row.rowNumber} className={row.disposition === "CONFLICT" || row.disposition === "INVALID" ? "bg-amber-50 align-top" : "align-top"}>
                    <td className="py-1 pr-3">{row.rowNumber}</td>
                    <td className="py-1 pr-3">{DISPOSITION_LABEL[row.disposition] ?? row.disposition}</td>
                    <td className="py-1 pr-3 whitespace-nowrap">{row.date.slice(0, 10)}</td>
                    <td className="py-1 pr-3">{row.type}</td>
                    <td className="py-1 pr-3">{row.instrument ?? ""}</td>
                    <td className="py-1 pr-3 text-right">{row.quantity ?? ""}</td>
                    <td className="py-1 pr-3 text-right whitespace-nowrap">
                      {row.amount ?? ""} {row.currency}
                    </td>
                    <td className="py-1">{row.messages.length ? row.messages.join("; ") : row.description ?? ""}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {preview.notes.length ? (
        <section>
          <h4 className="font-semibold">Notes</h4>
          <ul className="list-disc pl-5 text-muted">
            {preview.notes.map((note) => (
              <li key={note}>{note}</li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
