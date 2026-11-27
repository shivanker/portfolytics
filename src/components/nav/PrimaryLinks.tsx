"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { ANALYTICS_ROUTES, activeAnalyticsRoute, analyticsLink, isAnalyticsPath } from "@/components/analytics/shell/url-state";

const linkClass =
  "relative flex items-center whitespace-nowrap text-[13px] font-[560] text-muted hover:text-ink aria-[current=page]:font-[710] aria-[current=page]:text-pine max-sm:h-[39px] max-sm:text-[12px] after:absolute after:inset-x-0 after:bottom-0 after:h-[3px] after:bg-transparent aria-[current=page]:after:bg-teal";

/** Links without the current URL's parameters (used before search params are available). */
export function PrimaryLinksFallback() {
  return <PrimaryLinksView pathname={null} params={null} />;
}

/**
 * The four analytics links. On an analytics page they carry the global scope, period and
 * benchmark, so moving between analytics pages keeps the view; from a Ledger page they
 * open the defaults (Ledger keeps its own state, and browser Back restores analytics).
 */
export function PrimaryLinks() {
  const pathname = usePathname();
  const params = useSearchParams();
  return <PrimaryLinksView pathname={pathname} params={isAnalyticsPath(pathname) ? params : null} />;
}

function PrimaryLinksView({ pathname, params }: { pathname: string | null; params: URLSearchParams | null | ReturnType<typeof useSearchParams> }) {
  const active = activeAnalyticsRoute(pathname);
  return (
    <nav
      aria-label="Analytics"
      className="flex items-stretch gap-[21px] self-stretch max-[1100px]:gap-[15px] max-laptop:gap-[14px] max-sm:order-2 max-sm:grid max-sm:w-full max-sm:grid-cols-[repeat(4,auto)] max-sm:justify-between max-sm:gap-0"
    >
      {ANALYTICS_ROUTES.map((route) => (
        <Link
          key={route.href}
          href={analyticsLink(route.href, params)}
          className={linkClass}
          aria-current={active === route.href ? "page" : undefined}
        >
          {route.label}
        </Link>
      ))}
    </nav>
  );
}
