"use client";

import Link from "next/link";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { ChooseListingResponse, InstrumentReviewPage, InstrumentReviewRow, ListingAlternative, SuggestListingsResponse } from "@/lib/listings/types";
import { MetricStrip } from "@/components/analytics/shared/MetricStrip";
import { PanelHeader } from "@/components/analytics/shared/Panel";
import { SegmentedControl, useLocalParam } from "@/components/analytics/shared/SegmentedControl";
import { EmptyState } from "@/components/analytics/shared/states";
import { AutoValuationUpdates, UpdateNowButton, usePageOpenPrices } from "@/components/analytics/shared/UpdateNow";
import { ChangePanel, conflictText, type PanelMessage } from "@/components/listings/ChangePanel";
import { CONFIRMING, ReviewTable } from "@/components/listings/ReviewTable";
import { isConflict, listingRequest } from "@/components/listings/api";
import {
  FILTER_PARAM,
  REVIEW_FILTERS,
  SEARCH_STORAGE_KEY,
  cleanSearch,
  countsAfterChange,
  defaultFilter,
  filterRows,
  needsAcknowledgement,
  tabCounts,
  type ReviewFilter
} from "@/components/listings/review-model";
import { formatCount, plural } from "@/lib/ui/format";

/** Rows the page asks suggestions for by itself, at most, per visit (docs/PLAN.md WP29 Decision 2). */
export const AUTO_SUGGEST_LIMIT = 5;

const FILTER_WORD: Record<ReviewFilter, string> = { attention: "Want a look", open: "Open", closed: "Closed", all: "All" };

function loadSearch(): string {
  try {
    return cleanSearch(window.sessionStorage.getItem(SEARCH_STORAGE_KEY));
  } catch {
    return "";
  }
}

function saveSearch(search: string): void {
  try {
    if (search) window.sessionStorage.setItem(SEARCH_STORAGE_KEY, search);
    else window.sessionStorage.removeItem(SEARCH_STORAGE_KEY);
  } catch {
    // Storage can be unavailable; the filter then lasts as long as the page.
  }
}

type Data = Pick<InstrumentReviewPage, "rows" | "counts">;
type Open = { token: string; message: PanelMessage | null } | null;

/**
 * The instrument prices page body (docs/PLAN.md WP28 "The page"): what wants a look first,
 * everything else visible but quiet. Each change goes through the listing routes and replaces
 * its row with the route's answer; a stale save reloads the page's rows from the server.
 *
 * A visit that opens with instruments the user holds still being matched (`counts.pending`, with
 * market data on) starts WP30's on-open preparation (WP32 phase 1): the page-open price refresh,
 * then a few prepare steps when it counts instruments without a listing, under the same per-tab
 * throttle as the analytics pages (`AutoValuationUpdates`). The rows reload when it is done.
 */
export function InstrumentReview({ page }: { page: InstrumentReviewPage }) {
  // Decided once per visit: the rows the page opened with, not those a reload brings.
  const [prepareOnOpen] = useState(() => page.marketDataEnabled && page.counts.pending > 0);
  return (
    <AutoValuationUpdates enabled={prepareOnOpen}>
      <InstrumentReviewBody page={page} />
    </AutoValuationUpdates>
  );
}

function InstrumentReviewBody({ page }: { page: InstrumentReviewPage }) {
  const router = useRouter();
  const idPrefix = useId();
  const [source, setSource] = useState(page);
  const [data, setData] = useState<Data>({ rows: page.rows, counts: page.counts });
  const [stale, setStale] = useState(page.valuationStale);
  // A refresh (Update now, a conflict) brings a new page: take its rows, keep the user's place.
  if (source !== page) {
    setSource(page);
    setData({ rows: page.rows, counts: page.counts });
    setStale(page.valuationStale);
  }

  const [initialFilter] = useState(() => defaultFilter(page));
  const [filter, setFilterParam] = useLocalParam<ReviewFilter>(FILTER_PARAM, initialFilter, REVIEW_FILTERS);
  const [search, setSearchState] = useState("");
  const [keep, setKeep] = useState<ReadonlySet<string>>(new Set());
  const [saved, setSaved] = useState<ReadonlySet<string>>(new Set());
  const [open, setOpen] = useState<Open>(null);
  const [busy, setBusy] = useState<Record<string, string>>({});
  const [extras, setExtras] = useState<Record<string, ListingAlternative[]>>({});
  const [announcement, setAnnouncement] = useState("");
  const [autoSuggesting, setAutoSuggesting] = useState<number>(0);
  const triggers = useRef(new Map<string, { desktop: HTMLButtonElement | null; phone: HTMLButtonElement | null }>());
  const alive = useRef(true);

  // After hydration: the text filter saved in this tab (never in the URL).
  useEffect(() => {
    // Session storage is read only in the browser, after hydration, so the first render matches the server's.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSearchState(loadSearch());
  }, []);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const setFilter = (next: ReviewFilter) => {
    setKeep(new Set());
    setFilterParam(next);
  };
  const setSearch = (next: string) => {
    const cleaned = cleanSearch(next);
    setSearchState(cleaned);
    saveSearch(cleaned);
  };

  const replaceRow = useCallback((next: InstrumentReviewRow) => {
    setData((current) => {
      const before = current.rows.find((row) => row.instrumentToken === next.instrumentToken);
      if (!before) return current;
      return {
        rows: current.rows.map((row) => (row.instrumentToken === next.instrumentToken ? next : row)),
        counts: countsAfterChange(current.counts, before, next)
      };
    });
  }, []);

  const addAlternatives = useCallback((token: string, alternatives: ListingAlternative[]) => {
    if (alternatives.length === 0) return;
    setExtras((current) => ({ ...current, [token]: [...(current[token] ?? []), ...alternatives] }));
  }, []);

  const setRowBusy = useCallback((token: string, text: string | null) => {
    setBusy((current) => {
      const next = { ...current };
      if (text === null) delete next[token];
      else next[token] = text;
      return next;
    });
  }, []);

  // WP32: once the on-open preparation is done and has changed what the page shows (a prepare step
  // ran, or the stored valuation no longer matches its inputs), the rows are read again. A step that
  // built the valuation has already refreshed the page (`afterPrices: "built"`).
  const openFlow = usePageOpenPrices();
  const matching = openFlow.prices === "running";
  const reloaded = useRef(false);
  useEffect(() => {
    if (openFlow.prices !== "settled" || openFlow.afterPrices !== "rebuild" || reloaded.current) return;
    reloaded.current = true;
    router.refresh();
  }, [openFlow.prices, openFlow.afterPrices, router]);

  // WP29: ask for suggestions by itself for a few rows that want them, one request at a time.
  const asked = useRef(false);
  useEffect(() => {
    if (asked.current || !page.suggestionsEnabled || !page.marketDataEnabled) return;
    asked.current = true;
    const tokens = page.rows.filter((row) => row.suggestible).slice(0, AUTO_SUGGEST_LIMIT).map((row) => row.instrumentToken);
    if (tokens.length === 0) return;
    void (async () => {
      setAutoSuggesting(tokens.length);
      for (const token of tokens) {
        const result = await listingRequest<SuggestListingsResponse>("/api/listings/suggest", "POST", { instrumentToken: token });
        if (!alive.current) return;
        if (!result.ok) {
          if (result.status === 429 || result.status === 503 || result.status === 0) break;
          continue;
        }
        addAlternatives(token, result.data.alternatives);
        replaceRow(result.data.row);
        // The request may have published a listing (the model's, or an identifier provider's found
        // on the way): the server says whether the stored valuation now predates its inputs.
        if (result.data.valuationStale) setStale(true);
        if (result.data.answer === "UNAVAILABLE" && result.data.unavailableReason !== "no_time") break;
      }
      if (alive.current) setAutoSuggesting(0);
    })();
  }, [page, addAlternatives, replaceRow]);

  const registerTrigger = useCallback((token: string, element: HTMLButtonElement | null, copy: "desktop" | "phone") => {
    const entry = triggers.current.get(token) ?? { desktop: null, phone: null };
    entry[copy] = element;
    triggers.current.set(token, entry);
  }, []);

  /** Back to the Change button the user started from (whichever copy is visible). */
  const focusTrigger = (token: string) => {
    const entry = triggers.current.get(token);
    if (!entry) return;
    const visible = [entry.desktop, entry.phone].find((element) => element && element.offsetParent !== null);
    (visible ?? entry.desktop ?? entry.phone)?.focus();
  };

  const closePanel = (token: string) => {
    setOpen(null);
    // After the panel row unmounts.
    requestAnimationFrame(() => focusTrigger(token));
  };

  const onToggle = (row: InstrumentReviewRow) => {
    if (open?.token === row.instrumentToken) closePanel(row.instrumentToken);
    else setOpen({ token: row.instrumentToken, message: null });
  };

  const markChanged = (token: string, sentence: string) => {
    setKeep((current) => new Set(current).add(token));
    setSaved((current) => new Set(current).add(token));
    setAnnouncement(sentence);
  };

  /** One-click Confirm of the listing in use; a disagreeing listing opens the panel for the acknowledgement. */
  const onConfirm = async (row: InstrumentReviewRow) => {
    if (!row.listing) return;
    if (needsAcknowledgement(row.evidence)) {
      setOpen({ token: row.instrumentToken, message: null });
      return;
    }
    const symbol = row.listing.symbol;
    setRowBusy(row.instrumentToken, CONFIRMING);
    const result = await listingRequest<ChooseListingResponse>("/api/listings/choice", "PUT", {
      instrumentToken: row.instrumentToken,
      kind: "LISTING",
      symbol,
      origin: "CONFIRMED",
      expectedRevision: row.choice?.revision ?? null
    });
    setRowBusy(row.instrumentToken, null);
    if (!alive.current) return;
    if (result.ok) {
      replaceRow(result.data.row);
      setStale(result.data.valuationStale);
      markChanged(row.instrumentToken, `Confirmed. ${row.file.name} stays priced from ${symbol}.`);
      return;
    }
    if (isConflict(result)) {
      setOpen({ token: row.instrumentToken, message: { kind: "error", text: conflictText(result) } });
      router.refresh();
      return;
    }
    setOpen({ token: row.instrumentToken, message: { kind: "error", text: result.message } });
  };

  const panelIdOf = (token: string) => `${idPrefix}-panel-${token}`;

  const renderPanel = (row: InstrumentReviewRow) => (
    <ChangePanel
      key={row.instrumentToken}
      row={row}
      extra={extras[row.instrumentToken] ?? []}
      suggestionsEnabled={page.suggestionsEnabled}
      panelId={panelIdOf(row.instrumentToken)}
      initialMessage={open?.token === row.instrumentToken ? open.message : null}
      onRowChanged={(next, valuationStale, sentence) => {
        replaceRow(next);
        if (valuationStale !== null) setStale(valuationStale);
        if (sentence) {
          markChanged(row.instrumentToken, sentence);
          closePanel(row.instrumentToken);
        }
      }}
      onAlternatives={(alternatives) => addAlternatives(row.instrumentToken, alternatives)}
      onBusy={(text) => setRowBusy(row.instrumentToken, text)}
      onConflict={() => router.refresh()}
      onClose={() => closePanel(row.instrumentToken)}
    />
  );

  // ---- Empty ledger ---------------------------------------------------------

  if (data.rows.length === 0) {
    return (
      <EmptyState
        title="Add transactions to see how they are priced"
        actions={
          <Link href="/imports" className="btn btn-solid">
            Go to Imports
          </Link>
        }
      >
        Each instrument in your ledger appears here with the market listing that prices it, and the evidence from your own trades.
      </EmptyState>
    );
  }

  const counts = data.counts;
  const tabs = tabCounts(data.rows);
  // A row with its panel open stays in view whatever its state becomes.
  const visible = filterRows(data.rows, filter, search, open ? new Set([...keep, open.token]) : keep);
  const searching = search.trim() !== "";
  const filterOptions = REVIEW_FILTERS.map((value) => ({ value, label: `${FILTER_WORD[value]} (${formatCount(tabs[value])})` }));
  // Under "Want a look" a row the user just settled stays in view; the count says so, so that it
  // never contradicts the filter's own number.
  const settled = filter === "attention" ? visible.filter((row) => !row.attention).length : 0;
  const listed = visible.length - settled;
  const settledText = settled > 0 ? `, plus ${formatCount(settled)} that no longer ${settled === 1 ? "wants" : "want"} a look` : "";
  const listCountText = `${searching ? `${formatCount(listed)} of ${plural(data.rows.length, "instrument")}` : plural(listed, "instrument")}${settledText}`;
  // Instruments the user holds that matching has not reached yet: nothing is known about them.
  const pendingHeld = counts.pending;

  return (
    <>
      <p role="status" aria-live="polite" className="sr-only">
        {announcement}
      </p>

      {stale ? (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-panel border border-wash-line bg-wash px-4 py-2 text-compact text-ink">
          <p className="m-0">Your changes apply at the next valuation build.</p>
          <UpdateNowButton valuation={null} />
        </div>
      ) : null}

      {!page.marketDataEnabled ? (
        <div className="mb-3 rounded-panel border border-wash-line bg-wash px-4 py-3 text-compact text-ink" role="note">
          <p className="m-0 font-[620]">Market prices are switched off for this installation.</p>
          <p className="m-0 mt-0.5 text-muted">Every instrument is valued from your own trade prices, so there is nothing to choose here until they are switched on.</p>
        </div>
      ) : null}

      <MetricStrip
        label="How your instruments are priced"
        metrics={[
          { key: "attention", label: "Want a look", value: formatCount(counts.attention), sub: "Instruments you hold" },
          { key: "matched", label: "Matched", value: formatCount(counts.matched), sub: "Priced automatically" },
          { key: "chosen", label: "Your choices", value: formatCount(counts.chosen), sub: "Apply to your portfolio only" },
          { key: "noMarketPrice", label: "Ledger prices", value: formatCount(counts.noMarketPrice), sub: "Valued from your trade prices" }
        ]}
      />

      <div className="mt-3 grid gap-1 text-compact">
        {counts.attention === 0 && page.marketDataEnabled ? (
          pendingHeld > 0 ? (
            <p className="m-0 text-muted">Nothing wants a look so far.</p>
          ) : (
            <p className="m-0 text-gain-ink">
              <span aria-hidden="true">✓ </span>Nothing wants a look. Every instrument you hold is priced from a listing your trades agree with, or as you chose.
            </p>
          )
        ) : null}
        {counts.pending > 0 ? (
          <p className="m-0 text-muted">
            {plural(counts.pending, "instrument is", "instruments are")} still being matched.{" "}
            {matching ? "Matching them now; this list updates when it is done." : "Matching runs after each import; refresh in a minute to see the result."}
          </p>
        ) : null}
        {autoSuggesting > 0 ? (
          <p className="m-0 text-muted" role="status">
            Looking for listings for {plural(autoSuggesting, "instrument")} that have none…
          </p>
        ) : null}
      </div>

      <section className="panel-flush my-4 max-sm:my-3" aria-labelledby={`${idPrefix}-title`}>
        <div className="px-5 pt-4 max-sm:px-[13px] max-sm:pt-[13px]">
          <PanelHeader
            titleId={`${idPrefix}-title`}
            title="Your instruments"
            subtitle="Each one with the listing that prices it and what your own trades say about it."
            className="!mb-0"
          />
        </div>
        <div className="flex flex-wrap items-center gap-2 px-5 pb-4 pt-[18px] max-sm:px-[13px] max-sm:py-[13px]">
          <SegmentedControl label="Show instruments" options={filterOptions} value={filter} onChange={setFilter} className="mr-auto max-w-full flex-wrap max-sm:mr-0" />
          <input
            type="search"
            className="field w-[220px] max-sm:w-full"
            aria-label="Find an instrument by name, ticker, ISIN, or account"
            placeholder="Find an instrument…"
            value={search}
            maxLength={80}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>
        <p role="status" aria-live="polite" className="sr-only">
          {searching ? `Showing ${listCountText}` : ""}
        </p>

        {visible.length === 0 ? (
          <div className="px-5 pb-5 max-sm:px-[13px]">
            {searching ? (
              <EmptyState
                actions={
                  <button type="button" className="btn" onClick={() => setSearch("")}>
                    Clear search
                  </button>
                }
              >
                No instruments match “{search.trim()}”.
              </EmptyState>
            ) : filter === "attention" ? (
              <EmptyState
                title={pendingHeld > 0 ? "Nothing wants a look so far" : "Nothing wants a look"}
                actions={
                  <button type="button" className="btn" onClick={() => setFilter("open")}>
                    Show open positions
                  </button>
                }
              >
                {pendingHeld > 0
                  ? `Nothing so far: ${plural(pendingHeld, "instrument you hold is", "instruments you hold are")} still being matched.`
                  : "Every instrument you hold is priced from a listing your trades agree with, or as you chose."}
              </EmptyState>
            ) : (
              <EmptyState>{filter === "closed" ? "No closed positions." : filter === "open" ? "No open positions." : "No instruments."}</EmptyState>
            )}
          </div>
        ) : (
          <ReviewTable
            rows={visible}
            caption={`${FILTER_WORD[filter]}: ${listCountText}`}
            actions={page.marketDataEnabled}
            openToken={page.marketDataEnabled ? (open?.token ?? null) : null}
            busy={busy}
            saved={saved}
            panelIdOf={panelIdOf}
            renderPanel={renderPanel}
            onToggle={onToggle}
            onConfirm={(row) => void onConfirm(row)}
            registerTrigger={registerTrigger}
          />
        )}
        <p className="m-0 px-5 py-2.5 text-legend text-muted max-sm:px-[13px]">
          {listCountText} · <span aria-hidden="true">✓</span> agrees with your trades · <span aria-hidden="true">!</span> disagrees · <span aria-hidden="true">?</span> not confirmed
        </p>
      </section>
    </>
  );
}
