"use client";

import { useCallback, useEffect, useMemo } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { hrefWith } from "@/components/analytics/shell/url-state";
import { useAnalyticsNavigation } from "@/components/analytics/shell/AnalyticsNavigation";
import { localRegisterParams, readRegisterState, writeRegisterState, type RegisterState, type StatusTab } from "@/components/analytics/holdings/register";

/** sessionStorage key holding the register's last local state, for the detail breadcrumb. */
export const REGISTER_STORAGE_KEY = "portfolytics:holdings-register";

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
 * The register's page-local state in the URL. Client-only changes (search, grouping, column
 * set, sort) replace the history entry without a server round trip, so Back from a holding
 * restores them; the status tab needs the server and navigates in a transition.
 */
export function useRegisterState(): {
  state: RegisterState;
  update: (patch: Partial<Omit<RegisterState, "status">>) => void;
  setStatus: (status: StatusTab, label: string) => void;
} {
  const pathname = usePathname() ?? "/holdings";
  const searchParams = useSearchParams();
  const { navigate } = useAnalyticsNavigation();
  const state = useMemo(() => readRegisterState(searchParams), [searchParams]);

  useEffect(() => {
    saveRegisterLocal(localRegisterParams(searchParams).toString());
  }, [searchParams]);

  const update = useCallback(
    (patch: Partial<Omit<RegisterState, "status">>) => {
      const next = writeRegisterState(searchParams, { ...readRegisterState(searchParams), ...patch });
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
