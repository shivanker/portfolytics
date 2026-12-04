"use client";

import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import type {
  CheckListingResponse,
  ChooseListingRequest,
  ChooseListingResponse,
  InstrumentReviewRow,
  ListingAlternative,
  ListingEvidence,
  LookupListingsResponse,
  SuggestListingsResponse
} from "@/lib/listings/types";
import { InspectorButton } from "@/components/analytics/shared/Inspector";
import { EvidenceLine } from "@/components/listings/EvidenceLine";
import { isConflict, listingRequest, type ListingFailure } from "@/components/listings/api";
import { SOURCE_LABEL, foundByText, mergeAlternatives, needsAcknowledgement } from "@/components/listings/review-model";
import { plural } from "@/lib/ui/format";

export type PanelMessage = { kind: "error" | "info"; text: string };

/** Longest lookup query the route takes (docs/PLAN.md WP28 "Lookup"). */
export const MAX_LOOKUP_LENGTH = 40;

const UNAVAILABLE_TEXT: Record<NonNullable<SuggestListingsResponse["unavailableReason"]>, string> = {
  disabled: "Suggestions are switched off for this installation.",
  daily_limit: "Suggestions have reached today’s limit. Try again tomorrow.",
  rate_limited: "Too many requests just now. Try again in a minute.",
  error: "Suggestions could not be fetched. Try again later.",
  no_time: "There wasn’t time to check the suggestions. Try again."
};

/** What a conflict says: the route's reason, then what happened to the user's selection. */
export function conflictText(failure: ListingFailure): string {
  return `${failure.message} We reloaded this instrument and kept your selection, so you can save it again.`;
}

type Selection = { kind: "current" } | { kind: "alternative"; symbol: string } | { kind: "none" };
const keyOf = (selection: Selection | null) => (selection === null ? "" : selection.kind === "alternative" ? `alt:${selection.symbol}` : selection.kind);

function initialSelection(row: InstrumentReviewRow, alternatives: readonly ListingAlternative[]): Selection | null {
  if (row.choice?.kind === "NO_MARKET_DATA" || (row.state === "NO_MARKET_PRICE" && !row.listing)) return { kind: "none" };
  if (row.listing) return { kind: "current" };
  const passing = alternatives.find((alternative) => alternative.evidence.outcome === "PASSED");
  return passing ? { kind: "alternative", symbol: passing.symbol } : null;
}

/**
 * What is picked, read against the row as it is now. The panel outlives a reload of its row, and
 * the reload can make the picked alternative the listing in use (another window chose it), drop
 * it, or drop the listing in use; a pick that names nothing on the page is no pick.
 */
function reconcileSelection(picked: Selection | null, row: InstrumentReviewRow, alternatives: readonly ListingAlternative[]): Selection | null {
  if (picked?.kind === "current") return row.listing ? picked : null;
  if (picked?.kind !== "alternative") return picked;
  if (alternatives.some((alternative) => alternative.symbol === picked.symbol)) return picked;
  return row.listing?.symbol === picked.symbol ? { kind: "current" } : null;
}

/**
 * The change panel of one instrument (docs/PLAN.md WP28 "The page"): the current listing and its
 * alternatives with their evidence, a lookup by ticker or ISIN, suggestions when enabled, "No
 * market price", and save. A listing the user's trades disagree with needs the acknowledgement
 * before it can be saved. A stale save (409) reloads the row and keeps the selection.
 */
export function ChangePanel({
  row,
  extra,
  suggestionsEnabled,
  panelId,
  initialMessage = null,
  onRowChanged,
  onAlternatives,
  onBusy,
  onConflict,
  onClose
}: {
  row: InstrumentReviewRow;
  /** Alternatives that checks, lookups, and suggestions added in this visit. */
  extra: readonly ListingAlternative[];
  suggestionsEnabled: boolean;
  panelId: string;
  /** A message to open with (a row-level Confirm that failed). */
  initialMessage?: PanelMessage | null;
  /** The route answered a new row; `saved` is the sentence to announce when the panel closes. */
  onRowChanged: (row: InstrumentReviewRow, valuationStale: boolean | null, saved: string | null) => void;
  onAlternatives: (alternatives: ListingAlternative[]) => void;
  onBusy: (text: string | null) => void;
  /** A stale save: reload the page's rows from the server. */
  onConflict: () => void;
  onClose: () => void;
}) {
  const headingId = useId();
  const lookupId = useId();
  const ackId = useId();
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  /** The control an action started from, to give focus back to when the action ends. */
  const startedFrom = useRef<HTMLElement | null>(null);
  const alternatives = mergeAlternatives(row, extra);
  const [picked, setSelection] = useState<Selection | null>(() => initialSelection(row, alternatives));
  // A reloaded row (after a conflict) can move what was picked: the alternative may now be the
  // listing in use, or be gone, and the listing in use may be gone.
  const selection = reconcileSelection(picked, row, alternatives);
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [message, setMessage] = useState<PanelMessage | null>(initialMessage);
  const [overrides, setOverrides] = useState<Record<string, ListingEvidence>>({});
  const [query, setQuery] = useState("");
  const name = row.file.name;

  // Focus moves into the panel as it opens (an aria-expanded disclosure).
  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  // A control is disabled while its request runs, and a browser drops focus from a disabled
  // control to the document, where Escape no longer reaches the panel. When the action ends,
  // focus goes back to the control it started from, or to the heading if that control is gone.
  useEffect(() => {
    if (busy !== null) return;
    const from = startedFrom.current;
    startedFrom.current = null;
    // Only when focus was dropped: a user who moved it elsewhere meanwhile keeps it there.
    const active = document.activeElement;
    if (!from || !panelRef.current || (active !== null && active !== document.body)) return;
    if (from.isConnected && !from.matches(":disabled")) from.focus();
    else headingRef.current?.focus();
  }, [busy]);

  const currentEvidence = row.listing ? (overrides[row.listing.symbol] ?? row.evidence) : null;
  const evidenceOfAlternative = (alternative: ListingAlternative) => overrides[alternative.symbol] ?? alternative.evidence;
  const selectedAlternative = selection?.kind === "alternative" ? alternatives.find((alternative) => alternative.symbol === selection.symbol) ?? null : null;
  const selectedEvidence = selection?.kind === "current" ? currentEvidence : selectedAlternative ? evidenceOfAlternative(selectedAlternative) : null;
  const mustAcknowledge = needsAcknowledgement(selectedEvidence);

  function select(next: Selection) {
    setSelection(next);
    setAcknowledged(false);
  }

  async function run<T>(action: string, progress: string, request: () => Promise<{ ok: true; data: T } | ListingFailure>): Promise<T | null> {
    const focused = document.activeElement;
    startedFrom.current = focused instanceof HTMLElement && panelRef.current?.contains(focused) ? focused : null;
    setBusy(progress);
    setBusyAction(action);
    onBusy(progress);
    setMessage(null);
    try {
      const result = await request();
      if (result.ok) return result.data;
      if (isConflict(result)) {
        setMessage({ kind: "error", text: conflictText(result) });
        onConflict();
      } else {
        if (result.code === "MISMATCH_NOT_ACKNOWLEDGED" && result.evidence) {
          const symbol = selection?.kind === "current" ? row.listing?.symbol : selection?.kind === "alternative" ? selection.symbol : undefined;
          const evidence = result.evidence;
          if (symbol) setOverrides((current) => ({ ...current, [symbol]: evidence }));
          setAcknowledged(false);
        }
        setMessage({ kind: "error", text: result.message });
      }
      return null;
    } finally {
      setBusy(null);
      setBusyAction(null);
      onBusy(null);
    }
  }

  // ---- Save, undo ---------------------------------------------------------

  const alreadyCurrent =
    (selection?.kind === "current" && row.choice?.kind === "LISTING") || (selection?.kind === "none" && (row.choice?.kind === "NO_MARKET_DATA" || row.state === "NO_MARKET_PRICE"));
  const saveLabel =
    selection === null
      ? "Choose a listing"
      : alreadyCurrent
        ? selection.kind === "none"
          ? "Already valued from your trade prices"
          : "Already your choice"
        : selection.kind === "current"
          ? "Confirm this listing"
          : selection.kind === "none"
            ? "Use my trade prices"
            : "Use this listing";
  const canSave = selection !== null && !alreadyCurrent && !busy && (!mustAcknowledge || acknowledged);

  async function save() {
    if (!selection || !canSave) return;
    const expectedRevision = row.choice?.revision ?? null;
    let body: ChooseListingRequest;
    let progress: string;
    let saved: string;
    if (selection.kind === "none") {
      body = { instrumentToken: row.instrumentToken, kind: "NO_MARKET_DATA", expectedRevision };
      progress = "Saving…";
      saved = `Saved. ${name} is now valued from your own trade prices.`;
    } else {
      const symbol = selection.kind === "current" ? row.listing!.symbol : selection.symbol;
      const origin = selection.kind === "current" ? "CONFIRMED" : selectedAlternative!.origin;
      body = { instrumentToken: row.instrumentToken, kind: "LISTING", symbol, origin, expectedRevision, ...(acknowledged ? { acknowledgeMismatch: true } : {}) };
      progress = selection.kind === "current" ? `Confirming ${symbol}…` : `Fetching prices for ${symbol}…`;
      saved = selection.kind === "current" ? `Confirmed. ${name} stays priced from ${symbol}.` : `Saved. ${name} is now priced from ${symbol}.`;
    }
    const answer = await run<ChooseListingResponse>("save", progress, () => listingRequest("/api/listings/choice", "PUT", body));
    if (answer) onRowChanged(answer.row, answer.valuationStale, saved);
  }

  async function undo() {
    if (!row.choice || busy) return;
    const answer = await run<ChooseListingResponse>("undo", "Undoing your choice…", () =>
      listingRequest("/api/listings/choice", "DELETE", { instrumentToken: row.instrumentToken, expectedRevision: row.choice!.revision })
    );
    if (answer) onRowChanged(answer.row, answer.valuationStale, `Your choice is undone. ${name} is priced automatically again.`);
  }

  // ---- Check, lookup, suggest --------------------------------------------

  async function check(alternative: ListingAlternative) {
    const answer = await run<CheckListingResponse>(`check:${alternative.symbol}`, `Checking ${alternative.symbol} against your trades…`, () =>
      listingRequest("/api/listings/check", "POST", { instrumentToken: row.instrumentToken, symbol: alternative.symbol })
    );
    if (!answer) return;
    // Keep what found it: the origin decides what the choice records.
    const checked = { ...alternative, ...answer.alternative, origin: alternative.origin, foundBy: alternative.foundBy, confidence: alternative.confidence };
    setOverrides((current) => Object.fromEntries(Object.entries(current).filter(([symbol]) => symbol !== alternative.symbol)));
    onAlternatives([checked]);
    setMessage({ kind: "info", text: `${alternative.symbol}: ${checked.evidence.sentence}` });
  }

  async function lookup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = query.trim();
    if (!trimmed || busy) return;
    const answer = await run<LookupListingsResponse>("lookup", `Looking up “${trimmed}”…`, () =>
      listingRequest("/api/listings/lookup", "POST", { instrumentToken: row.instrumentToken, query: trimmed.slice(0, MAX_LOOKUP_LENGTH) })
    );
    if (!answer) return;
    onAlternatives(answer.alternatives);
    const found = answer.alternatives.filter((alternative) => alternative.symbol !== row.listing?.symbol);
    const passing = found.find((alternative) => alternative.evidence.outcome === "PASSED");
    if (passing) select({ kind: "alternative", symbol: passing.symbol });
    const what = answer.query === "ISIN" ? `ISIN ${trimmed}` : `“${trimmed}”`;
    const text =
      answer.alternatives.length === 0
        ? `No listings found for ${what}.`
        : `Found ${plural(answer.alternatives.length, "listing")} for ${what}.${passing ? ` ${passing.symbol} matches your trades and is selected.` : ""}${answer.incomplete ? " Only the first few were checked in time; use Check on the others." : ""}`;
    setMessage({ kind: "info", text });
  }

  async function suggest() {
    const answer = await run<SuggestListingsResponse>("suggest", "Asking for suggested listings…", () => listingRequest("/api/listings/suggest", "POST", { instrumentToken: row.instrumentToken }));
    if (!answer) return;
    onAlternatives(answer.alternatives);
    // The request may have published a listing (the model's, or an identifier provider's found on
    // the way): the server says whether the stored valuation now predates its inputs.
    onRowChanged(answer.row, answer.valuationStale ? true : null, null);
    if (answer.answer === "UNAVAILABLE") {
      setMessage({ kind: "error", text: UNAVAILABLE_TEXT[answer.unavailableReason ?? "error"] });
    } else if (answer.answer === "NONE" || answer.alternatives.length === 0) {
      setMessage({ kind: "info", text: "No suggestions for this instrument. Try looking it up by ticker or ISIN." });
    } else {
      const passing = answer.alternatives.find((alternative) => alternative.evidence.outcome === "PASSED");
      if (passing && !answer.published) select({ kind: "alternative", symbol: passing.symbol });
      setMessage({
        kind: "info",
        text: answer.published
          ? "A suggested listing matched your trades and now prices this instrument for everyone who holds it."
          : `${plural(answer.alternatives.length, "suggested listing")}, each checked against your trades.`
      });
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== "Escape" || busy) return;
    // An inspector dialog inside the panel closes itself first.
    if ((event.target as Element).closest?.('[role="dialog"]')) return;
    event.stopPropagation();
    onClose();
  }

  // ---- Rendering ------------------------------------------------------------

  const optionClass = (selected: boolean) =>
    `flex min-h-[44px] flex-1 cursor-pointer items-start gap-3 rounded-md border px-3 py-2.5 ${selected ? "border-pine bg-panel shadow-[0_0_0_1px_var(--pine)]" : "border-line bg-panel hover:border-muted"}`;
  const radioName = `listing-${panelId}`;

  return (
    <div id={panelId} ref={panelRef} role="group" aria-labelledby={headingId} aria-busy={busy !== null} onKeyDown={onKeyDown} className="whitespace-normal rounded-md border border-wash-line bg-wash p-4 text-left max-sm:p-3">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
        <h3 id={headingId} ref={headingRef} tabIndex={-1} className="text-[15px] font-heavy tracking-[-0.012em] focus:outline-none focus-visible:ring-2 focus-visible:ring-teal">
          Choose how {name} is priced
        </h3>
        <InspectorButton label="How we check a listing" title="How we check" buttonText="How we check" align="right">
          <p className="m-0">
            For each of your trades we look at the listing’s lowest and highest price on that day. If your trade prices fall inside those ranges, the listing is almost
            certainly the one your broker traded; if they fall outside, it is probably a different exchange, currency, or unit (pence instead of pounds).
          </p>
        </InspectorButton>
      </div>
      <p className="text-sub mt-1">Pick the listing your broker traded. Your choice applies to your portfolio only.</p>

      <fieldset className="mt-3">
        <legend className="sr-only">Listings for {name}</legend>
        <ul className="m-0 grid list-none gap-2 p-0">
          {row.listing ? (
            <li className="flex flex-wrap items-start gap-2">
              <label className={optionClass(selection?.kind === "current")}>
                <input type="radio" name={radioName} className="mt-1" checked={selection?.kind === "current"} onChange={() => select({ kind: "current" })} disabled={busy !== null} />
                <span className="min-w-0 flex-1">
                  <span className="font-[650]">{row.listing.symbol}</span>
                  <span className="text-meta">{[row.listing.exchange, row.listing.quoteCurrency].filter(Boolean).map((part) => ` · ${part}`)}</span>
                  <span className="ml-2 inline-flex rounded border border-wash-line bg-wash px-1.5 py-px align-middle text-[11px] font-[600] text-pine">In use now</span>
                  <span className="text-meta block">{SOURCE_LABEL[row.listing.source]}</span>
                  {currentEvidence ? <EvidenceLine evidence={currentEvidence} className="mt-1" /> : null}
                </span>
              </label>
            </li>
          ) : null}
          {alternatives.map((alternative) => {
            const evidence = evidenceOfAlternative(alternative);
            const selected = selection?.kind === "alternative" && selection.symbol === alternative.symbol;
            const checkable = evidence.outcome === "NOT_FETCHED" || evidence.outcome === "ERROR";
            return (
              <li key={alternative.symbol} className="flex flex-wrap items-start gap-2">
                <label className={optionClass(selected)}>
                  <input
                    type="radio"
                    name={radioName}
                    className="mt-1"
                    checked={selected}
                    onChange={() => select({ kind: "alternative", symbol: alternative.symbol })}
                    disabled={busy !== null}
                  />
                  <span className="min-w-0 flex-1">
                    <span className="font-[650]">{alternative.symbol}</span>
                    <span className="text-meta">{[alternative.exchange, alternative.quoteCurrency].filter(Boolean).map((part) => ` · ${part}`)}</span>
                    <span className="text-meta block">{foundByText(alternative)}</span>
                    <EvidenceLine evidence={evidence} className="mt-1" />
                  </span>
                </label>
                {checkable ? (
                  <button type="button" className="btn self-center" disabled={busy !== null} onClick={() => void check(alternative)} aria-label={`Check ${alternative.symbol} against your trades`}>
                    {busyAction === `check:${alternative.symbol}` ? "Checking…" : evidence.outcome === "ERROR" ? "Check again" : "Check"}
                  </button>
                ) : null}
              </li>
            );
          })}
          <li className="flex">
            <label className={optionClass(selection?.kind === "none")}>
              <input type="radio" name={radioName} className="mt-1" checked={selection?.kind === "none"} onChange={() => select({ kind: "none" })} disabled={busy !== null} />
              <span className="min-w-0 flex-1">
                <span className="font-[650]">No market price: use my own trade prices</span>
                <span className="text-meta block">Each day is valued at the price of your latest trade. Useful for a fund no price provider lists, such as a workplace pension.</span>
              </span>
            </label>
          </li>
        </ul>
      </fieldset>

      <div className="mt-3 flex flex-wrap items-end gap-2">
        <form className="flex min-w-0 flex-1 flex-wrap items-end gap-2" onSubmit={(event) => void lookup(event)} role="search" aria-label={`Find a listing for ${name}`}>
          <label htmlFor={lookupId} className="flex min-w-[200px] flex-1 flex-col text-legend font-[600] text-muted max-sm:min-w-0">
            Find a listing
            <input
              id={lookupId}
              type="text"
              inputMode="text"
              autoComplete="off"
              spellCheck={false}
              className="field mt-1 bg-panel text-ink"
              placeholder="VUSA.L or IE00…"
              maxLength={MAX_LOOKUP_LENGTH}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              aria-describedby={`${lookupId}-hint`}
            />
          </label>
          <button type="submit" className="btn" disabled={busy !== null || query.trim() === ""}>
            {busyAction === "lookup" ? "Looking up…" : "Look up"}
          </button>
          <p id={`${lookupId}-hint`} className="text-meta m-0 w-full">
            A ticker with its exchange suffix, or an ISIN.
          </p>
        </form>
        {suggestionsEnabled ? (
          <button type="button" className="btn mb-[22px] max-sm:mb-0" disabled={busy !== null} onClick={() => void suggest()}>
            {busyAction === "suggest" ? "Asking…" : "Suggest listings"}
          </button>
        ) : null}
      </div>

      {mustAcknowledge ? (
        <div className="mt-3 rounded-md border border-berry/40 bg-heat-neg-1 px-3 py-2.5 text-compact text-loss-ink">
          <label htmlFor={ackId} className="flex cursor-pointer items-start gap-2">
            <input id={ackId} type="checkbox" className="mt-0.5" checked={acknowledged} onChange={(event) => setAcknowledged(event.target.checked)} disabled={busy !== null} />
            <span>Use it anyway: my trade prices do not match it</span>
          </label>
          <p className="m-0 mt-1 pl-6 text-legend">Your portfolio will be valued from this listing, with a warning that your trades disagree.</p>
        </div>
      ) : null}

      {message ? (
        <p role={message.kind === "error" ? "alert" : "status"} className={`mt-3 rounded-md px-3 py-2 text-compact ${message.kind === "error" ? "border border-berry/40 bg-panel text-loss-ink" : "bg-panel text-ink"}`}>
          {message.text}
        </p>
      ) : null}
      <p role="status" aria-live="polite" className={busy ? "text-meta mt-2" : "sr-only"}>
        {busy ?? ""}
      </p>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button type="button" className="btn btn-solid" disabled={!canSave} aria-busy={busyAction === "save"} onClick={() => void save()}>
          {busyAction === "save" && busy ? busy : saveLabel}
        </button>
        {row.choice ? (
          <button type="button" className="btn" disabled={busy !== null} onClick={() => void undo()}>
            {busyAction === "undo" ? "Undoing…" : "Undo my choice"}
          </button>
        ) : null}
        <button type="button" className="btn" disabled={busy !== null} onClick={onClose}>
          Close
        </button>
      </div>
    </div>
  );
}
