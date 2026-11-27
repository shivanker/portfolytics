"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";

/**
 * State for a controlled popover or disclosure menu: Escape and outside clicks close it,
 * and closing by Escape returns focus to the trigger. `onDismiss` runs whenever it closes
 * without an explicit commit (use it to discard a draft).
 */
export function usePopover<T extends HTMLElement = HTMLButtonElement>(options: { onDismiss?: () => void } = {}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<T | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const panelId = useId();
  const onDismissRef = useRef(options.onDismiss);
  useEffect(() => {
    onDismissRef.current = options.onDismiss;
  });

  const close = useCallback((reason: "commit" | "dismiss" = "dismiss", restoreFocus = false) => {
    setOpen(false);
    if (reason === "dismiss") onDismissRef.current?.();
    if (restoreFocus) triggerRef.current?.focus();
  }, []);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: PointerEvent) {
      const container = containerRef.current;
      if (container && event.target instanceof Node && !container.contains(event.target)) close("dismiss");
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.stopPropagation();
        close("dismiss", true);
      }
    }
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, close]);

  const toggle = useCallback(() => {
    setOpen((value) => {
      if (value) onDismissRef.current?.();
      return !value;
    });
  }, []);

  return {
    open,
    setOpen,
    toggle,
    close,
    triggerRef,
    panelRef,
    containerRef,
    panelId,
    triggerProps: { "aria-expanded": open, "aria-controls": panelId } as const
  };
}
