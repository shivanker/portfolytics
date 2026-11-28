"use client";

import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import type { AllocationSlice, DecimalString, Dimension } from "@/lib/analytics/types";
import { categoryMap, resolveSelection, type CategoryMap, type Selection } from "@/components/analytics/diversification/allocation";
import type { ColourMode } from "@/components/analytics/diversification/dimensions";

/**
 * Page-local state shared by the allocation map, the breakdown, the history and the
 * classification editor: the selected bucket (`slice`), the tile colour mode (`colour`)
 * and the instrument open in the editor (`edit`). React state is the source of truth; each
 * change is mirrored into the address bar with `history.replaceState` (Next keeps its
 * router in sync), so a direct link reproduces the view without a server round trip.
 *
 * It also computes the page's single colour assignment, so every chart and table colours a
 * category the same way.
 */
export type DiversificationContextInfo = {
  /** Global parameters for links into holding detail ("" when all default). */
  linkQuery: string;
  accountNames: Record<string, string>;
  /** Total portfolio value in scope (the fixed denominator). */
  total: DecimalString;
  /** False when some holding has no usable price or FX: weights are unknown. */
  complete: boolean;
  unpricedCount: number;
};

type DiversificationStateValue = DiversificationContextInfo & {
  dimension: Dimension;
  slices: readonly AllocationSlice[];
  map: CategoryMap;
  selection: Selection | null;
  select: (key: string | null) => void;
  colour: ColourMode;
  setColour: (mode: ColourMode) => void;
  editorOpen: boolean;
  setEditorOpen: (open: boolean) => void;
  /** The instrument being edited, by the user's instrument token (also in the URL as `edit`). */
  editId: string | null;
  /** Opens the classification editor on an instrument (by token) and scrolls it into view. */
  editInstrument: (instrumentToken: string) => void;
  setEditId: (instrumentToken: string) => void;
};

const Context = createContext<DiversificationStateValue | null>(null);

export const EDITOR_ID = "classification-editor";

function mirror(key: string, value: string | null) {
  if (typeof window === "undefined") return;
  try {
    const url = new URL(window.location.href);
    if (value === null || value === "") url.searchParams.delete(key);
    else url.searchParams.set(key, value);
    window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
  } catch {
    // The address bar is a convenience; the view still works without it.
  }
}

export function DiversificationProvider({
  dimension,
  slices,
  initial,
  info,
  children
}: {
  dimension: Dimension;
  slices: readonly AllocationSlice[];
  initial: { slice: string | null; colour: ColourMode; edit: string | null };
  info: DiversificationContextInfo;
  children: ReactNode;
}) {
  const map = useMemo(() => categoryMap(slices), [slices]);
  // The selection belongs to one dimension: a dimension change (server navigation) clears it.
  const [selected, setSelected] = useState<{ key: string | null; dimension: Dimension }>({ key: initial.slice, dimension });
  const [colour, setColourState] = useState<ColourMode>(initial.colour);
  const [editId, setEditIdState] = useState<string | null>(initial.edit);
  const [editorOpen, setEditorOpen] = useState<boolean>(initial.edit !== null);

  const selectionKey = selected.dimension === dimension ? selected.key : null;
  const selection = useMemo(() => resolveSelection(selectionKey, slices, map), [selectionKey, slices, map]);

  const select = useCallback(
    (key: string | null) => {
      setSelected({ key, dimension });
      mirror("slice", key);
    },
    [dimension]
  );
  const setColour = useCallback((mode: ColourMode) => {
    setColourState(mode);
    mirror("colour", mode === "category" ? null : mode);
  }, []);
  const setEditId = useCallback((instrumentToken: string) => {
    setEditIdState(instrumentToken);
    mirror("edit", instrumentToken);
  }, []);
  const editInstrument = useCallback(
    (instrumentToken: string) => {
      setEditId(instrumentToken);
      setEditorOpen(true);
      if (typeof window !== "undefined") {
        window.requestAnimationFrame?.(() => {
          const editor = document.getElementById(EDITOR_ID);
          editor?.scrollIntoView?.({ block: "start", behavior: "smooth" });
          editor?.querySelector<HTMLSelectElement>("select")?.focus({ preventScroll: true });
        });
      }
    },
    [setEditId]
  );

  const value = useMemo(
    () => ({ ...info, dimension, slices, map, selection, select, colour, setColour, editorOpen, setEditorOpen, editId, editInstrument, setEditId }),
    [info, dimension, slices, map, selection, select, colour, setColour, editorOpen, editId, editInstrument, setEditId]
  );
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

export function useDiversificationState(): DiversificationStateValue {
  const value = useContext(Context);
  if (!value) throw new Error("useDiversificationState must be used inside <DiversificationProvider>");
  return value;
}
