"use client";

import { useCallback, useEffect, useId, useState } from "react";
import { formatInstant } from "@/lib/ui/format";
import { fetchMarketLinks, LINK_STATUS_LABELS, putMarketLink, validateListingSymbol, type MarketLinkRow } from "@/components/settings/settings-api";

type Load = { kind: "loading" } | { kind: "ready"; links: MarketLinkRow[] } | { kind: "error"; message: string };
type Save = { kind: "idle" } | { kind: "pending" } | { kind: "saved"; text: string } | { kind: "error"; text: string };
type Mode = "symbol" | "none";

/** How a link was found, in words (UX review item 12). Unknown methods print as given. */
export const METHOD_LABELS: Record<string, string> = {
  ledger_symbol: "Ledger symbol",
  exchange_suffix: "Ledger symbol with exchange suffix",
  openfigi_figi: "OpenFIGI (FIGI)",
  openfigi_isin: "OpenFIGI (ISIN)",
  yahoo_isin: "Yahoo search (ISIN)",
  manual: "Manual override"
};

/** The form's starting point for an instrument: its current pricing, never another row's draft. */
export function draftFor(row: MarketLinkRow | undefined): { mode: Mode; symbol: string } {
  if (!row) return { mode: "symbol", symbol: "" };
  return { mode: row.status === "NO_MARKET_DATA" ? "none" : "symbol", symbol: row.listing ?? "" };
}

/**
 * What saving the draft would do for the selected row: nothing (no change), an invalid
 * symbol, pinning the current automatic match as a manual override, a new manual link, or
 * marking the instrument as having no market data. Save is enabled only for the last three.
 */
export function linkAction(row: MarketLinkRow | undefined, mode: Mode, symbol: string):
  | { kind: "none" }
  | { kind: "invalid"; message: string | null }
  | { kind: "pin"; symbol: string }
  | { kind: "link"; symbol: string }
  | { kind: "noData" } {
  if (!row) return { kind: "none" };
  if (mode === "none") return row.status === "NO_MARKET_DATA" ? { kind: "none" } : { kind: "noData" };
  if (!symbol.trim()) return { kind: "invalid", message: null };
  const checked = validateListingSymbol(symbol);
  if (!checked.ok) return { kind: "invalid", message: checked.message };
  const same = row.listing !== null && row.listing.toUpperCase() === checked.symbol.toUpperCase();
  if (same && row.status === "MANUAL") return { kind: "none" };
  if (same) return { kind: "pin", symbol: checked.symbol };
  return { kind: "link", symbol: checked.symbol };
}

/** One sentence on how the selected instrument is priced now. */
function currentPricing(row: MarketLinkRow): string {
  const method = row.method ? (METHOD_LABELS[row.method] ?? row.method).toLowerCase() : null;
  if (row.status === "NO_MARKET_DATA") return `${row.name} is marked as having no market data.`;
  if (row.listing) return `${row.name} is priced from ${row.listing}${method ? ` (${method})` : ""}.`;
  return `${row.name} has no listing yet.`;
}

/**
 * ADMIN-only market-data panel: how each instrument is priced (from
 * `GET /api/market-data/links`), and a manual link form that pins an instrument to a
 * listing symbol or marks it as having no market data
 * (`PUT /api/market-data/links`, the instrument in the body). Choosing an instrument starts the form
 * from that instrument's own pricing and clears earlier feedback; Save is enabled only for a
 * valid change, and re-entering the current automatic match pins it as a manual override.
 * The page renders it only for admins; the routes enforce the role too. A missing route or a network failure shows a message with
 * Retry, and the rest of Settings keeps working.
 */
export function MarketDataPanel({ fetchImpl }: { fetchImpl?: typeof fetch }) {
  const ids = useId();
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [instrumentId, setInstrumentId] = useState("");
  const [mode, setMode] = useState<Mode>("symbol");
  const [symbol, setSymbol] = useState("");
  const [save, setSave] = useState<Save>({ kind: "idle" });
  const links = load.kind === "ready" ? load.links : [];
  const row = links.find((l) => l.instrumentId === instrumentId);
  const action = linkAction(row, mode, symbol);

  /** Selects an instrument and starts the form from its own pricing (UX review item 12). */
  const startDraft = useCallback((next: MarketLinkRow | undefined) => {
    const draft = draftFor(next);
    setInstrumentId(next?.instrumentId ?? "");
    setMode(draft.mode);
    setSymbol(draft.symbol);
  }, []);

  const reload = useCallback(
    async (keep?: Save) => {
      setLoad({ kind: "loading" });
      const result = await fetchMarketLinks(fetchImpl);
      if (result.ok) {
        setLoad({ kind: "ready", links: result.links });
        setInstrumentId((current) => {
          const next = result.links.find((l) => l.instrumentId === current) ?? result.links[0];
          const draft = draftFor(next);
          setMode(draft.mode);
          setSymbol(draft.symbol);
          return next?.instrumentId ?? "";
        });
        setSave(keep ?? { kind: "idle" });
      } else setLoad({ kind: "error", message: result.message });
    },
    [fetchImpl]
  );

  useEffect(() => {
    // Initial load on mount; `reload` only sets state after its fetch settles.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void reload();
  }, [reload]);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (save.kind === "pending" || !row) return;
    if (action.kind === "none" || action.kind === "invalid") return;
    const body: { symbol: string } | { noMarketData: true } = action.kind === "noData" ? { noMarketData: true } : { symbol: action.symbol };
    const name = row.name;
    setSave({ kind: "pending" });
    const result = await putMarketLink(row.instrumentId, body, fetchImpl);
    if (!result.ok) {
      setSave({ kind: "error", text: result.message });
      return;
    }
    const text =
      action.kind === "noData"
        ? `${name} is marked as having no market data; it uses fallback pricing.`
        : action.kind === "pin"
          ? `${name} is pinned to ${action.symbol} as a manual override.`
          : `${name} is now linked to ${action.symbol}.`;
    void reload({ kind: "saved", text });
  }

  const buttonLabel =
    save.kind === "pending"
      ? "Saving…"
      : mode === "none"
        ? "Mark as no market data"
        : action.kind === "pin"
          ? "Pin as manual override"
          : "Save link";
  const invalid = action.kind === "invalid" && action.message ? action.message : null;

  return (
    // min-w-0: the links table scrolls inside its region instead of widening the Settings grid.
    <section className="min-w-0 rounded-lg border border-line bg-panel p-5" aria-labelledby={`${ids}-title`}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id={`${ids}-title`} className="text-lg font-semibold">
          Market data
        </h2>
        <span className="rounded border border-line bg-paper px-1.5 py-px text-[11px] text-muted">Administrators only</span>
      </div>
      <p className="mt-2 text-sm text-muted">How each instrument is priced. Link one to a listing by hand when the automatic match is wrong or missing.</p>

      {load.kind === "loading" ? (
        <p role="status" className="mt-4 text-sm text-muted">
          Loading market-data links…
        </p>
      ) : load.kind === "error" ? (
        <div role="status" className="mt-4 rounded border border-line bg-paper px-4 py-3 text-sm">
          <p className="font-medium">Couldn’t load market-data links</p>
          <p className="mt-1 text-muted">{load.message}</p>
          <button type="button" className="btn mt-3" onClick={() => void reload()}>
            Retry
          </button>
        </div>
      ) : load.links.length === 0 ? (
        <p className="mt-4 rounded border border-dashed border-line px-4 py-5 text-center text-sm text-muted">No instruments have been checked for market data yet.</p>
      ) : (
        <>
          <div className="scroll-region mt-4 rounded border border-line" role="region" aria-label="Market-data links" tabIndex={0} style={{ maxHeight: 360 }}>
            <table className="data-table has-sticky-head">
              <thead>
                <tr>
                  <th scope="col">Instrument</th>
                  <th scope="col" className="is-left">
                    Status
                  </th>
                  <th scope="col" className="is-left">
                    Listing
                  </th>
                  <th scope="col" className="is-left">
                    Method
                  </th>
                  <th scope="col">Checked</th>
                </tr>
              </thead>
              <tbody>
                {load.links.map((link) => (
                  <tr key={link.instrumentId}>
                    <th scope="row" className="!whitespace-normal">
                      {link.name}
                      {link.ledgerSymbol ? <small>{link.ledgerSymbol}</small> : null}
                    </th>
                    <td className="is-left">
                      {LINK_STATUS_LABELS[link.status] ?? link.status}
                      {link.note ? <small className="max-w-[260px] whitespace-normal">{link.note}</small> : null}
                    </td>
                    <td className="is-left">{link.listing ?? "—"}</td>
                    <td className="is-left">{link.method ? (METHOD_LABELS[link.method] ?? link.method) : "—"}</td>
                    <td>{link.checkedAt ? formatInstant(link.checkedAt) : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <form className="mt-4 grid gap-3 sm:grid-cols-[minmax(220px,1.4fr)_auto_minmax(160px,1fr)_auto] sm:items-end" onSubmit={submit} noValidate>
            <div>
              <label htmlFor={`${ids}-instrument`} className="block text-sm font-medium">
                Instrument
              </label>
              <select
                id={`${ids}-instrument`}
                className="select mt-1 w-full"
                value={instrumentId}
                onChange={(event) => {
                  startDraft(load.links.find((l) => l.instrumentId === event.target.value));
                  setSave({ kind: "idle" });
                }}
              >
                {load.links.map((link) => (
                  <option key={link.instrumentId} value={link.instrumentId}>
                    {link.name}
                    {link.ledgerSymbol ? ` (${link.ledgerSymbol})` : ""}
                  </option>
                ))}
              </select>
            </div>
            <fieldset className="m-0 border-0 p-0">
              <legend className="text-sm font-medium">Pricing</legend>
              <span className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-sm">
                <label className="inline-flex min-h-[36px] items-center gap-1.5">
                  <input type="radio" name={`${ids}-mode`} checked={mode === "symbol"} onChange={() => setMode("symbol")} />
                  Link to a listing
                </label>
                <label className="inline-flex min-h-[36px] items-center gap-1.5">
                  <input type="radio" name={`${ids}-mode`} checked={mode === "none"} onChange={() => setMode("none")} />
                  No market data
                </label>
              </span>
            </fieldset>
            <div>
              <label htmlFor={`${ids}-symbol`} className="block text-sm font-medium">
                Listing symbol
              </label>
              <input
                id={`${ids}-symbol`}
                className="field mt-1 w-full"
                placeholder="e.g. VWRP.L"
                autoCapitalize="characters"
                spellCheck={false}
                value={symbol}
                disabled={mode === "none"}
                aria-invalid={invalid ? true : undefined}
                aria-describedby={`${ids}-current`}
                onChange={(event) => {
                  setSymbol(event.target.value);
                  if (save.kind !== "pending") setSave({ kind: "idle" });
                }}
              />
            </div>
            <button type="submit" className="btn btn-solid min-h-[40px]" disabled={save.kind === "pending" || action.kind === "none" || action.kind === "invalid"}>
              {buttonLabel}
            </button>
          </form>
          <p id={`${ids}-current`} className="mt-2 text-sm text-muted">
            {row ? currentPricing(row) : ""}
            {action.kind === "none" && row ? " No change to save." : action.kind === "pin" ? " Saving keeps this listing even if the automatic match changes later." : ""}
          </p>
          <p
            className={`mt-1 text-sm ${save.kind === "error" || invalid ? "text-loss-ink" : "text-muted"}`}
            role={save.kind === "error" || invalid ? "alert" : "status"}
          >
            {invalid ?? (save.kind === "saved" || save.kind === "error" ? save.text : "")}
          </p>
        </>
      )}
    </section>
  );
}
