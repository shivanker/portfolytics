import Link from "next/link";
import { Suspense } from "react";
import type { User } from "@prisma/client";
import { PrimaryLinks, PrimaryLinksFallback } from "@/components/nav/PrimaryLinks";
import { LedgerMenu, ProfileMenu } from "@/components/nav/LedgerMenu";

export function BrandMark({ className = "h-[29px] w-[29px] max-sm:h-[26px] max-sm:w-[26px]" }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" aria-hidden="true" className={className}>
      <rect width="32" height="32" rx="8" fill="var(--brand-bed)" />
      <g stroke="var(--brand-mark)" strokeLinecap="round" strokeWidth="2.5" fill="none">
        <path d="M7 24V14l6-6" />
        <path d="M13 24V14l6-6" />
        <path d="M19 24V14l6-6" />
      </g>
    </svg>
  );
}

/**
 * The single header on every route (DESIGN_SPEC "Routes and controls"): brand, the four
 * analytics links, the Ledger menu, the base-currency indicator, and profile with sign out.
 * Server component: only the email and base currency reach the client.
 */
export function Nav({ user }: { user: Pick<User, "email" | "baseCurrency"> }) {
  const identity = { email: user.email, baseCurrency: user.baseCurrency };
  return (
    <>
      <header className="border-b border-line bg-panel">
        <a
          href="#content-start"
          className="sr-only rounded bg-panel px-3 py-2 text-compact shadow-popover focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50"
        >
          Skip to content
        </a>
        <div className="page-shell flex min-h-[62px] items-center gap-[38px] max-[1100px]:gap-[25px] max-laptop:gap-5 max-sm:min-h-0 max-sm:flex-wrap max-sm:gap-0">
          <Link
            href="/"
            className="flex items-center gap-[9px] text-[20px] font-bold tracking-[-0.055em] text-ink max-sm:h-12 max-sm:text-[19px]"
          >
            <BrandMark />
            Portfolytics
          </Link>
          <Suspense fallback={<PrimaryLinksFallback />}>
            <PrimaryLinks />
          </Suspense>
          <div className="ml-auto flex items-center gap-[15px] text-[13px] max-laptop:gap-[9px] max-sm:order-1">
            <LedgerMenu identity={identity} />
            <span className="border-l border-line pl-[15px] text-muted max-laptop:pl-[9px]" title="Base currency">
              <span className="sr-only">Base currency </span>
              {identity.baseCurrency}
            </span>
            <ProfileMenu identity={identity} />
          </div>
        </div>
      </header>
      {/* Skip-link target that works on every page, including the Ledger pages. */}
      <span id="content-start" tabIndex={-1} className="sr-only">
        Content
      </span>
    </>
  );
}
