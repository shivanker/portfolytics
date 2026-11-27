import type { ReactNode } from "react";
import type { User } from "@prisma/client";
import { Nav } from "@/components/Nav";

/**
 * A minimal analytics frame for when the services cannot answer (not implemented on this
 * deployment, or a page-level failure): header navigation, the title and the content.
 */
export function FallbackShell({ user, title, subtitle, children }: { user: Pick<User, "email" | "baseCurrency">; title: string; subtitle?: ReactNode; children: ReactNode }) {
  return (
    <>
      <Nav user={user} />
      <main id="main" className="page-shell">
        <div className="mb-[22px] mt-8 max-sm:mb-3.5 max-sm:mt-5">
          <h1 className="text-title max-sm:text-[36px] max-sm:leading-[1.08]">{title}</h1>
          {subtitle ? <p className="mt-[7px] text-body text-muted">{subtitle}</p> : null}
        </div>
        {children}
        <footer className="mb-8 mt-[25px] flex justify-between gap-2.5 border-t border-line py-[13px] text-legend text-muted">
          <span>Portfolytics · Ledger-derived valuations</span>
          <span>{user.baseCurrency}</span>
        </footer>
      </main>
    </>
  );
}
