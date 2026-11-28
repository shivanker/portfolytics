"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { hrefWith } from "@/components/analytics/shell/url-state";
import { useAnalyticsNavigation } from "@/components/analytics/shell/AnalyticsNavigation";
import { cleanSearch, LEGACY_SEARCH_PARAM, localRegisterParams, readRegisterState, writeRegisterState, type RegisterState, type StatusTab } from "@/components/analytics/holdings/register";

/** sessionStorage key holding the register's last local state, for the detail breadcrumb. */
export const REGISTER_STORAGE_KEY = "portfolytics:holdings-register";
/** sessionStorage key holding the register's search text (never a URL; review 2, finding 7). */
export const REGISTER_SEARCH_STORAGE_KEY = "portfolytics:holdings-search";

export function saveRegisterSearch(search: string): void {
  try {
    if (search) window.sessionStorage.setItem(REGISTER_SEARCH_STORAGE_KEY, search);
    else window.sessionStorage.removeItem(REGISTER_SEARCH_STORAGE_KEY);
  } catch {
    // Storage can be unavailable; the search then lasts as long as the page.
  }
}

export function loadRegisterSearch(): string {
  try {
    return cleanSearch(window.sessionStorage.getItem(REGISTER_SEARCH_STORAGE_KEY));
  } catch {
    return "";
  }
}

export function saveRegisterLocal(query: string): void {
  try {
    window.sessionStorage.setItem(REGISTER_STORAGE_KEY, query);
  } catch {
    // Storage can be unavailable (private mode, blocked site data); Back still restores the URL.
  }
}

export function loadRegisterLocal(): string | null {
  try {
    return window.sessionStorage.getItem(REGISTER_STORAGE_KEY);
  } catch {
    return null;
  }
}

/**
 * The register's page-local state. Grouping, column set, and sort live in the URL and replace the
 * history entry without a server round trip, so Back from a holding restores them; the status tab
 * needs the server and navigates in a transition. The search text lives only in component state
 * and session storage (restored when the user comes back from a holding), never in a URL: a
 * query string travels to the server, and its access log, with the next navigation that keeps it
 * (review 2, finding 7).
 */
export function useRegisterState(): {
  state: RegisterState;
  update: (patch: Partial<Omit<RegisterState, "status">>) => void;
  setStatus: (status: StatusTab, label: string) => void;
} {
  const pathname = usePathname() ?? "/holdings";
  const searchParams = useSearchParams();
  const { navigate } = useAnalyticsNavigation();
  const [search, setSearch] = useState("");
  const state = useMemo(() => ({ ...readRegisterState(searchParams), search }), [searchParams, search]);

  // After hydration (the server renders no search): the search saved in this tab, and an older
  // link's search parameter removed from the address bar.
  useEffect(() => {
    // Session storage is read only in the browser, after hydration, so the first render matches the server's.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSearch(loadRegisterSearch());
  }, []);
  useEffect(() => {
    if (searchParams.get(LEGACY_SEARCH_PARAM) !== null) {
      window.history.replaceState(null, "", hrefWith(pathname, writeRegisterState(searchParams, readRegisterState(searchParams))));
    }
  }, [pathname, searchParams]);

  useEffect(() => {
    saveRegisterLocal(localRegisterParams(searchParams).toString());
  }, [searchParams]);

  const update = useCallback(
    (patch: Partial<Omit<RegisterState, "status">>) => {
      const { search: nextSearch, ...urlPatch } = patch;
      if (nextSearch !== undefined) {
        const cleaned = cleanSearch(nextSearch);
        setSearch(cleaned);
        saveRegisterSearch(cleaned);
      }
      if (Object.keys(urlPatch).length === 0) return;
      const next = writeRegisterState(searchParams, { ...readRegisterState(searchParams), ...urlPatch });
      window.history.replaceState(null, "", hrefWith(pathname, next));
    },
    [pathname, searchParams]
  );

  const setStatus = useCallback(
    (status: StatusTab, label: string) => {
      const next = writeRegisterState(searchParams, { ...readRegisterState(searchParams), status });
      navigate(hrefWith(pathname, next), { replace: true, label });
    },
    [navigate, pathname, searchParams]
  );

  return { state, update, setStatus };
}
