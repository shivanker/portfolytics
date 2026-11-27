"use client";

import { useEffect, useRef, useTransition } from "react";
import { useRouter } from "next/navigation";

/**
 * Retry for a failed section: re-renders the page on the server, keeping every other
 * section and the navigation usable. Takes focus when `autoFocus` is set (a failure the
 * user just triggered), and keeps it across the refresh.
 */
export function RetryButton({ label = "Retry", autoFocus = false, className = "btn" }: { label?: string; autoFocus?: boolean; className?: string }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const ref = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (autoFocus) ref.current?.focus();
  }, [autoFocus]);
  return (
    <button
      ref={ref}
      type="button"
      className={className}
      disabled={pending}
      onClick={() => startTransition(() => router.refresh())}
    >
      {pending ? "Retrying…" : label}
    </button>
  );
}
