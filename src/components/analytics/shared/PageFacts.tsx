"use client";

import { createContext, useContext, type ReactNode } from "react";

/**
 * Facts about the deployment and the user that the analytics shell knows and a few client
 * components need, without threading props through every page (WP31).
 */
export type PageFacts = {
  /** Market data is on (`MARKET_DATA_ENABLED`) and the page is not serving demo data: the evidence strip offers "Refresh". */
  marketData: boolean;
  /**
   * The zone every quote and rate time on the page was formatted in: the query's `timeZone` (the
   * displayed build's zone, not the user's current setting, which may have changed since the
   * build); null when unknown.
   */
  timeZone: string | null;
};

const NONE: PageFacts = { marketData: false, timeZone: null };

const PageFactsContext = createContext<PageFacts>(NONE);

/** Rendered by `AnalyticsShell`; outside it (component tests, other pages) every fact is off. */
export function PageFactsProvider({ marketData, timeZone, children }: PageFacts & { children: ReactNode }) {
  return <PageFactsContext.Provider value={{ marketData, timeZone }}>{children}</PageFactsContext.Provider>;
}

export function usePageFacts(): PageFacts {
  return useContext(PageFactsContext);
}
