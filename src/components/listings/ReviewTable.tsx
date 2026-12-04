"use client";

import { Fragment, type ReactNode } from "react";
import type { InstrumentReviewRow } from "@/lib/listings/types";
import { TableScroller } from "@/components/analytics/shared/table";
import { EvidenceLine } from "@/components/listings/EvidenceLine";
import { SOURCE_LABEL, canConfirm, identityLine, rowExplanation, rowHeadline } from "@/components/listings/review-model";

type Source = NonNullable<InstrumentReviewRow["listing"]>["source"] | "TRADE_PRICES_ADMIN";

const TAG_CLASS: Record<Source, string> = {
  AUTOMATIC: "border-line text-muted",
  ADMIN: "border-line text-muted",
  TRADE_PRICES_ADMIN: "border-line text-muted",
  YOUR_CHOICE: "border-wash-line bg-wash text-pine"
};

function Tag({ source, children }: { source: Source; children: ReactNode }) {
  return <span className={`inline-flex whitespace-nowrap rounded border px-1.5 py-px text-[11px] font-[600] ${TAG_CLASS[source]}`}>{children}</span>;
}

/** Which listing prices the instrument, and who decided. */
export function PricedFrom({ row, saved }: { row: InstrumentReviewRow; saved: boolean }) {
  const savedChip = saved ? (
    <span className="ml-1.5 inline-flex whitespace-nowrap text-[11px] font-[650] text-gain-ink">
      <span aria-hidden="true">✓&nbsp;</span>Saved
    </span>
  ) : null;
  if (row.listing) {
    const parts = [row.listing.exchange, row.listing.quoteCurrency].filter(Boolean).join(" · ");
    return (
      <>
        <span className="font-[620]">{row.listing.symbol}</span>
        {parts ? <small>{parts}</small> : null}
        <span className="mt-1 flex flex-wrap items-center gap-1">
          <Tag source={row.listing.source}>{SOURCE_LABEL[row.listing.source]}</Tag>
          {savedChip}
        </span>
      </>
    );
  }
  if (row.state === "NO_MARKET_PRICE") {
    const yours = row.choice?.kind === "NO_MARKET_DATA";
    return (
      <>
        <span className="font-[620]">Your trade prices</span>
        <span className="mt-1 flex flex-wrap items-center gap-1">
          <Tag source={yours ? "YOUR_CHOICE" : "TRADE_PRICES_ADMIN"}>{yours ? "Your choice" : "Set by an administrator"}</Tag>
          {savedChip}
        </span>
      </>
    );
  }
  if (row.state === "PENDING") return <span className="text-muted">Being matched…</span>;
  return (
    <>
      <span className="text-muted">No listing</span>
      <small>Valued from your trade prices</small>
      {savedChip}
    </>
  );
}

/** The headline (when the state needs words) and the evidence sentence, or an explanation. */
export function RowEvidence({ row }: { row: InstrumentReviewRow }) {
  const headline = rowHeadline(row);
  const explanation = rowExplanation(row);
  return (
    <div className="grid gap-1 whitespace-normal text-left">
      {headline ? <p className={`m-0 text-compact font-[620] ${row.attention || row.reason === "CHOSEN_LISTING_DISAGREES" ? "text-ink" : "text-muted"}`}>{headline}</p> : null}
      {row.evidence ? <EvidenceLine evidence={row.evidence} /> : null}
      {explanation ? <p className="text-meta m-0">{explanation}</p> : null}
    </div>
  );
}

/** The progress text of a one-click Confirm (the row shows it on that button only). */
export const CONFIRMING = "Confirming…";

export type RowActionProps = {
  open: boolean;
  busy: string | null;
  panelId: string;
  onToggle: (row: InstrumentReviewRow, trigger: HTMLButtonElement) => void;
  onConfirm: (row: InstrumentReviewRow) => void;
  registerTrigger: (token: string, element: HTMLButtonElement | null, copy: "desktop" | "phone") => void;
};

function RowActions({ row, open, busy, panelId, onToggle, onConfirm, registerTrigger, copy }: RowActionProps & { row: InstrumentReviewRow; copy: "desktop" | "phone" }) {
  return (
    <span className="inline-flex flex-wrap items-center gap-2" data-actions={copy}>
      {canConfirm(row) ? (
        <button type="button" className="btn btn-solid" disabled={busy !== null} aria-label={`Confirm ${row.listing!.symbol} for ${row.file.name}`} onClick={() => onConfirm(row)}>
          {busy === CONFIRMING ? busy : "Confirm"}
        </button>
      ) : null}
      <button
        type="button"
        className="btn"
        ref={(element) => registerTrigger(row.instrumentToken, element, copy)}
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        aria-label={`Change listing for ${row.file.name}`}
        disabled={busy !== null}
        onClick={(event) => onToggle(row, event.currentTarget)}
      >
        Change
        <span aria-hidden="true" className={`text-[10px] transition-transform ${open ? "rotate-90" : ""}`}>
          ▶
        </span>
      </button>
    </span>
  );
}

/**
 * The instruments table (docs/PLAN.md WP28 "The page"): identity, the listing that prices it,
 * the evidence in words, and the actions. On phones the evidence and actions wrap under the
 * identity in a row of their own; the change panel opens as a disclosure row beneath.
 */
export function ReviewTable({
  rows,
  caption,
  actions,
  openToken,
  busy,
  saved,
  panelIdOf,
  renderPanel,
  onToggle,
  onConfirm,
  registerTrigger
}: {
  rows: readonly InstrumentReviewRow[];
  caption: string;
  /** False when market data is off: listings cannot be changed, so the action column is hidden. */
  actions: boolean;
  openToken: string | null;
  busy: Readonly<Record<string, string>>;
  saved: ReadonlySet<string>;
  panelIdOf: (token: string) => string;
  renderPanel: (row: InstrumentReviewRow) => ReactNode;
} & Pick<RowActionProps, "onToggle" | "onConfirm" | "registerTrigger">) {
  const columns = actions ? 4 : 3;
  const fullWidthCell = "!whitespace-normal max-sm:!static max-sm:!max-w-none";
  return (
    <TableScroller label="Instruments and their listings">
      <table className="data-table is-flush pin-first">
        <caption className="sr-only">{caption}</caption>
        <thead>
          <tr>
            <th scope="col">Instrument</th>
            <th scope="col" className="is-left">
              Priced from
            </th>
            <th scope="col" className="is-left max-sm:hidden">
              Evidence
            </th>
            {actions ? (
              <th scope="col" className="max-sm:hidden">
                <span className="sr-only">Actions</span>
              </th>
            ) : null}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const token = row.instrumentToken;
            const open = openToken === token;
            const rowBusy = busy[token] ?? null;
            const actionProps = { row, open, busy: rowBusy, panelId: panelIdOf(token), onToggle, onConfirm, registerTrigger };
            return (
              <Fragment key={token}>
                <tr aria-busy={rowBusy !== null || undefined} data-token={token} className="align-top max-sm:[&>*]:border-b-0">
                  <th scope="row" className={`!whitespace-normal ${row.attention ? "shadow-[inset_3px_0_0_var(--berry)]" : ""}`}>
                    <span className="block min-w-[180px] max-w-[300px] font-[650] max-sm:min-w-0 max-sm:max-w-none max-sm:break-words">{row.file.name}</span>
                    {identityLine(row) ? <small>{identityLine(row)}</small> : null}
                    <small>
                      {row.accounts.map((account) => account.name).join(", ")}
                      {row.held ? "" : " · Closed"}
                    </small>
                    {row.attention ? <span className="sr-only">Wants a look.</span> : null}
                  </th>
                  <td className="is-left !whitespace-normal">
                    <PricedFrom row={row} saved={saved.has(token)} />
                  </td>
                  <td className="is-left min-w-[260px] max-w-[440px] max-sm:hidden" data-cell="evidence">
                    <RowEvidence row={row} />
                  </td>
                  {actions ? (
                    <td className="max-sm:hidden" data-cell="actions">
                      <RowActions {...actionProps} copy="desktop" />
                    </td>
                  ) : null}
                </tr>
                <tr className="sm:hidden" data-phone-row={token} aria-busy={rowBusy !== null || undefined}>
                  <td colSpan={columns} className={`is-left ${fullWidthCell}`}>
                    <RowEvidence row={row} />
                    {actions ? (
                      <div className="mt-2">
                        <RowActions {...actionProps} copy="phone" />
                      </div>
                    ) : null}
                  </td>
                </tr>
                {open ? (
                  <tr data-panel-row={token}>
                    <td colSpan={columns} className={`!p-3 ${fullWidthCell}`}>
                      {renderPanel(row)}
                    </td>
                  </tr>
                ) : null}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </TableScroller>
  );
}
