"use client";

import { useId, useState, type FormEvent, type MouseEvent } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import type { LocalDate, PeriodKey, ResolvedPeriod } from "@/lib/analytics/types";
import { usePopover } from "@/components/analytics/shared/usePopover";
import { useAnalyticsNavigation } from "@/components/analytics/shell/AnalyticsNavigation";
import { customPeriodHref, periodHref } from "@/components/analytics/shell/url-state";
import { PERIOD_PRESETS, periodButtonLabel, validateCustomRange, type PresetKey } from "@/components/analytics/shell/period";
import { formatDateRange } from "@/lib/ui/format";

type PeriodControlProps = {
  period: ResolvedPeriod;
  /** First activity in scope (date input minimum). */
  inception: LocalDate | null;
  /** Latest computable valuation date (date input maximum, preset anchor). */
  latest: LocalDate | null;
};

function isPlainClick(event: MouseEvent) {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

/**
 * The draft custom range. Shows incomplete or invalid dates from the URL for correction
 * (DESIGN_SPEC: "period=custom alone does not apply… display incomplete custom dates").
 */
export function CustomRangeForm({
  initialFrom,
  initialTo,
  min,
  max,
  onApply
}: {
  initialFrom: string;
  initialTo: string;
  min: LocalDate | null;
  max: LocalDate | null;
  onApply: (from: LocalDate, to: LocalDate) => void;
}) {
  const [from, setFrom] = useState(initialFrom);
  const [to, setTo] = useState(initialTo);
  const [attempted, setAttempted] = useState(false);
  const statusId = useId();
  const error = validateCustomRange(from, to, max);
  const showError = attempted && error;

  function submit(event: FormEvent) {
    event.preventDefault();
    setAttempted(true);
    if (validateCustomRange(from, to, max) === null) onApply(from, to);
  }

  return (
    <form noValidate onSubmit={submit} className="grid gap-2" aria-label="Custom dates">
      <label className="grid gap-1 text-legend text-muted">
        From
        <input
          type="date"
          name="from"
          className="field text-ink"
          value={from}
          min={min ?? undefined}
          max={max ?? undefined}
          onChange={(event) => setFrom(event.target.value)}
          aria-invalid={showError ? true : undefined}
          aria-describedby={statusId}
        />
      </label>
      <label className="grid gap-1 text-legend text-muted">
        To
        <input
          type="date"
          name="to"
          className="field text-ink"
          value={to}
          min={min ?? undefined}
          max={max ?? undefined}
          onChange={(event) => setTo(event.target.value)}
          aria-invalid={showError ? true : undefined}
          aria-describedby={statusId}
        />
      </label>
      <button type="submit" className="btn btn-solid">
        Apply dates
      </button>
      <small id={statusId} role="status" className="block min-h-[1.2em] text-legend text-loss-ink">
        {showError ? error : ""}
      </small>
    </form>
  );
}

/**
 * Period presets and custom dates (DESIGN_SPEC "Period control"). Desktop shows pills;
 * phones show one period button with a native select and date fields.
 */
export function PeriodControl({ period, inception, latest }: PeriodControlProps) {
  const pathname = usePathname() ?? "/";
  const searchParams = useSearchParams();
  const { navigate } = useAnalyticsNavigation();
  const { close: customClose, containerRef: customContainerRef, open: customOpen, panelId: customPanelId, toggle: customToggle, triggerProps: customTriggerProps, triggerRef: customTriggerRef } = usePopover();
  const { close: mobileClose, containerRef: mobileContainerRef, open: mobileOpen, panelId: mobilePanelId, toggle: mobileToggle, triggerProps: mobileTriggerProps, triggerRef: mobileTriggerRef } = usePopover();
  const [mobileChoice, setMobileChoice] = useState<PeriodKey>(period.key);

  // Raw URL values, so an incomplete custom range can be corrected rather than lost.
  const rawPeriod = searchParams.get("period")?.toUpperCase();
  const rawFrom = searchParams.get("from") ?? "";
  const rawTo = searchParams.get("to") ?? "";
  const initialFrom = rawPeriod === "CUSTOM" ? rawFrom : period.start;
  const initialTo = rawPeriod === "CUSTOM" ? rawTo : period.end;
  const customRequested = rawPeriod === "CUSTOM" && period.key !== "CUSTOM";

  function goPreset(key: PresetKey, event?: MouseEvent) {
    if (event && !isPlainClick(event)) return;
    event?.preventDefault();
    mobileClose("commit");
    navigate(periodHref(pathname, searchParams, key), { label: PERIOD_PRESETS.find((p) => p.key === key)?.long });
  }

  function applyCustom(from: LocalDate, to: LocalDate) {
    customClose("commit");
    mobileClose("commit");
    navigate(customPeriodHref(pathname, searchParams, from, to), { label: formatDateRange(from, to) });
  }

  return (
    <>
      <div className="hidden sm:block">
        <div className="seg" role="group" aria-label="Period">
          {PERIOD_PRESETS.map((preset) => {
            const active = period.key === preset.key;
            return (
              <a
                key={preset.key}
                className="seg-item"
                href={periodHref(pathname, searchParams, preset.key)}
                aria-current={active ? "true" : undefined}
                title={preset.long}
                onClick={(event) => goPreset(preset.key, event)}
              >
                {preset.short}
              </a>
            );
          })}
          <div className="relative" ref={customContainerRef}>
            <button
              type="button"
              ref={customTriggerRef}
              className="seg-item"
              data-active={period.key === "CUSTOM" ? "true" : undefined}
              aria-haspopup="dialog"
              {...customTriggerProps}
              onClick={customToggle}
            >
              Custom <span aria-hidden="true">⌄</span>
            </button>
            {customOpen ? (
              <div id={customPanelId} role="dialog" aria-label="Custom dates" className="popover right-0 w-[240px]">
                <CustomRangeForm initialFrom={initialFrom} initialTo={initialTo} min={inception} max={latest} onApply={applyCustom} />
              </div>
            ) : null}
          </div>
        </div>
        {customRequested ? (
          <p className="mt-1 text-right text-legend text-loss-ink" role="status">
            Those custom dates can’t be applied. Choose Custom to correct them.
          </p>
        ) : null}
      </div>

      <div className="relative sm:hidden" ref={mobileContainerRef}>
        <button
          type="button"
          ref={mobileTriggerRef}
          className="btn"
          aria-haspopup="dialog"
          {...mobileTriggerProps}
          onClick={() => {
            setMobileChoice(customRequested ? "CUSTOM" : period.key);
            mobileToggle();
          }}
        >
          <span className="sr-only">Period: </span>
          {periodButtonLabel(period.key)} <span aria-hidden="true" className="text-[11px]">⌄</span>
        </button>
        {mobileOpen ? (
          <div id={mobilePanelId} role="dialog" aria-label="Period" className="popover right-0 grid w-[min(260px,calc(100vw-30px))] gap-3">
            <label className="grid gap-1 text-legend text-muted">
              Period
              <select
                className="select text-ink"
                value={mobileChoice}
                onChange={(event) => {
                  const value = event.target.value as PeriodKey;
                  setMobileChoice(value);
                  if (value !== "CUSTOM") goPreset(value);
                }}
              >
                {PERIOD_PRESETS.map((preset) => (
                  <option key={preset.key} value={preset.key}>
                    {preset.key === "ALL" ? "All time" : preset.long}
                  </option>
                ))}
                <option value="CUSTOM">Custom dates</option>
              </select>
            </label>
            {mobileChoice === "CUSTOM" ? (
              <CustomRangeForm initialFrom={initialFrom} initialTo={initialTo} min={inception} max={latest} onApply={applyCustom} />
            ) : null}
          </div>
        ) : null}
      </div>
    </>
  );
}
