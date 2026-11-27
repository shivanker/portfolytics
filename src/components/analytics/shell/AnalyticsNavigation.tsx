"use client";

import { createContext, useCallback, useContext, useMemo, useState, useTransition, type ReactNode } from "react";
import { useRouter } from "next/navigation";

type NavigateOptions = { replace?: boolean; scroll?: boolean; label?: string };

type AnalyticsNavigationValue = {
  /** Navigate inside a transition so the current figures stay visible (and labelled) until the new ones arrive. */
  navigate: (href: string, options?: NavigateOptions) => void;
  pending: boolean;
  /** What the page is changing to, e.g. "3 accounts · 1Y", while pending. */
  pendingLabel: string | null;
  /** The scope and dates the visible figures belong to. */
  currentLabel: string;
};

const AnalyticsNavigationContext = createContext<AnalyticsNavigationValue | null>(null);

export function AnalyticsNavigationProvider({ currentLabel, children }: { currentLabel: string; children: ReactNode }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [pendingLabel, setPendingLabel] = useState<string | null>(null);

  const navigate = useCallback(
    (href: string, options: NavigateOptions = {}) => {
      setPendingLabel(options.label ?? null);
      startTransition(() => {
        if (options.replace) router.replace(href, { scroll: options.scroll ?? false });
        else router.push(href, { scroll: options.scroll ?? false });
      });
    },
    [router]
  );

  const value = useMemo(
    () => ({ navigate, pending, pendingLabel: pending ? pendingLabel : null, currentLabel }),
    [navigate, pending, pendingLabel, currentLabel]
  );
  return <AnalyticsNavigationContext.Provider value={value}>{children}</AnalyticsNavigationContext.Provider>;
}

/** Works without a provider too (plain router navigation), so controls can be reused anywhere. */
export function useAnalyticsNavigation(): AnalyticsNavigationValue {
  const context = useContext(AnalyticsNavigationContext);
  const router = useRouter();
  const fallback = useCallback(
    (href: string, options: NavigateOptions = {}) => {
      if (options.replace) router.replace(href, { scroll: options.scroll ?? false });
      else router.push(href, { scroll: options.scroll ?? false });
    },
    [router]
  );
  return context ?? { navigate: fallback, pending: false, pendingLabel: null, currentLabel: "" };
}

/**
 * Wraps page content. While a global control's navigation is pending, the old figures stay
 * on screen, dimmed, under a label naming the scope and dates they belong to (DESIGN_SPEC
 * "Loading": retain old content only if visibly labelled).
 */
export function PendingRegion({ children }: { children: ReactNode }) {
  const { pending, pendingLabel, currentLabel } = useAnalyticsNavigation();
  return (
    <div aria-busy={pending || undefined} className="relative">
      <p role="status" aria-live="polite" className={pending ? "sticky top-2 z-20 mb-3 flex justify-center" : "sr-only"}>
        {pending ? (
          <span className="rounded-full border border-line bg-panel px-3 py-1 text-legend text-muted shadow-popover">
            Updating{pendingLabel ? ` to ${pendingLabel}` : ""}… showing {currentLabel}
          </span>
        ) : null}
      </p>
      <div className={pending ? "opacity-60 transition-opacity" : undefined}>{children}</div>
    </div>
  );
}
