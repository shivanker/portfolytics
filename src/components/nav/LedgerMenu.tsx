"use client";

import Link from "next/link";
import { useRef, type KeyboardEvent } from "react";
import { usePathname } from "next/navigation";
import { usePopover } from "@/components/analytics/shared/usePopover";
import { LEDGER_ROUTES, isLedgerPath } from "@/components/analytics/shell/url-state";

type Identity = { email: string; baseCurrency: string };

/** Moves focus between the menu's links and buttons with the arrow, Home and End keys. */
function useRovingFocus() {
  const listRef = useRef<HTMLDivElement | null>(null);
  function onKeyDown(event: KeyboardEvent) {
    // The profile block is hidden from 900px (the profile button takes over there).
    const wide = typeof window.matchMedia === "function" && window.matchMedia("(min-width: 900px)").matches;
    const items = Array.from(listRef.current?.querySelectorAll<HTMLElement>("a[href], button:not([disabled])") ?? []).filter(
      (item) => !(wide && item.closest("[data-narrow-only]"))
    );
    if (!items.length) return;
    const index = items.indexOf(document.activeElement as HTMLElement);
    let next: number | null = null;
    if (event.key === "ArrowDown") next = index < 0 ? 0 : (index + 1) % items.length;
    else if (event.key === "ArrowUp") next = index <= 0 ? items.length - 1 : index - 1;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = items.length - 1;
    if (next !== null) {
      event.preventDefault();
      items[next].focus();
    }
  }
  return { listRef, onKeyDown };
}

export function SignOutForm({ className = "" }: { className?: string }) {
  return (
    <form action="/api/auth/logout" method="post" className={className}>
      <button className="btn w-full" type="submit">
        Sign out
      </button>
    </form>
  );
}

/**
 * The Ledger menu (DESIGN_SPEC "Routes and controls"): a keyboard-operable disclosure
 * listing Imports, Transactions, Reconciliation and Settings. The current page has a check
 * and an accessible "current page" label. Below 900px it also holds the profile and sign
 * out, because the profile button is hidden there.
 */
export function LedgerMenu({ identity }: { identity: Identity }) {
  const pathname = usePathname();
  const { close, containerRef, open, panelId, setOpen, toggle, triggerProps, triggerRef } = usePopover();
  const { listRef, onKeyDown: onListKeyDown } = useRovingFocus();
  const inLedger = isLedgerPath(pathname);

  function onTriggerKeyDown(event: KeyboardEvent) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setOpen(true);
      requestAnimationFrame(() => listRef.current?.querySelector<HTMLElement>("a[href]")?.focus());
    }
  }

  return (
    <div
      className="relative"
      ref={containerRef}
      onBlur={(event) => {
        if (open && event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) close("dismiss");
      }}
    >
      <button
        type="button"
        ref={triggerRef}
        className={`flex min-h-[44px] items-center gap-2 text-[13px] ${inLedger ? "font-[710] text-pine" : "text-ink"}`}
        {...triggerProps}
        onClick={toggle}
        onKeyDown={onTriggerKeyDown}
      >
        Ledger
        {inLedger ? <span className="sr-only">(current section)</span> : null}
        <span aria-hidden="true" className="text-[11px]">
          ⌄
        </span>
      </button>
      {open ? (
        <div id={panelId} ref={listRef} className="popover right-0 w-[min(260px,calc(100vw-30px))] p-2" onKeyDown={onListKeyDown}>
          <p className="px-2 pb-1 pt-1 text-legend text-muted">Ledger pages</p>
          <ul className="m-0 list-none p-0">
            {LEDGER_ROUTES.map((route) => {
              const current = pathname === route.href || pathname?.startsWith(`${route.href}/`);
              return (
                <li key={route.href}>
                  <Link
                    href={route.href}
                    className="flex min-h-[44px] items-start gap-2 rounded-md px-2 py-1.5 hover:bg-rail aria-[current=page]:bg-wash"
                    aria-current={current ? "page" : undefined}
                    onClick={() => close("commit")}
                  >
                    <span aria-hidden="true" className="w-3 flex-none pt-0.5 text-teal">
                      {current ? "✓" : ""}
                    </span>
                    <span className="min-w-0">
                      <span className="block text-compact font-[600] text-ink">
                        {route.label}
                        {current ? <span className="sr-only"> (current page)</span> : null}
                      </span>
                      <span className="block text-legend text-muted">{route.description}</span>
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
          <div data-narrow-only className="mt-1 border-t border-list-rule px-2 pb-1 pt-2 laptop:hidden">
            <p className="text-legend text-muted">Signed in as</p>
            <p className="truncate text-compact font-[600]">{identity.email}</p>
            <p className="mb-2 text-legend text-muted">Base currency {identity.baseCurrency}</p>
            <SignOutForm />
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** Profile and sign out (900px and wider). */
export function ProfileMenu({ identity }: { identity: Identity }) {
  const { containerRef, open, panelId, toggle, triggerProps, triggerRef } = usePopover();
  return (
    <div className="relative max-laptop:hidden" ref={containerRef}>
      <button
        type="button"
        ref={triggerRef}
        className="grid h-[44px] w-[44px] place-items-center"
        aria-label="Profile and sign out"
        {...triggerProps}
        onClick={toggle}
      >
        <span aria-hidden="true" className="grid h-[30px] w-[30px] place-items-center rounded-full border border-line bg-paper text-muted">
          <svg viewBox="0 0 20 20" className="h-[17px] w-[17px]" fill="none" stroke="currentColor" strokeWidth="1.4">
            <circle cx="10" cy="7.5" r="3" />
            <path d="M4.5 16c.8-2.8 3-4.2 5.5-4.2s4.7 1.4 5.5 4.2" />
          </svg>
        </span>
      </button>
      {open ? (
        <div id={panelId} className="popover right-0 w-[240px]">
          <p className="text-legend text-muted">Signed in as</p>
          <p className="truncate font-[600]">{identity.email}</p>
          <p className="mb-3 text-legend text-muted">Base currency {identity.baseCurrency}</p>
          <SignOutForm />
        </div>
      ) : null}
    </div>
  );
}
