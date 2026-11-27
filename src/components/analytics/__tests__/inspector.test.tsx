// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { clampShift, InspectorButton } from "@/components/analytics/shared/Inspector";
import { RowDetailButton } from "@/components/analytics/performance/RowDetail";

afterEach(() => cleanup());

describe("inspector placement", () => {
  it("keeps a 320px popover 16px inside the viewport on either side", () => {
    // A trigger near the right edge of a 1024px viewport, opening to the right.
    expect(clampShift(900, 1220, 1024)).toBe(1024 - 16 - 1220);
    // Opening to the left past the left edge.
    expect(clampShift(-40, 280, 1024)).toBe(56);
    // Already inside: no shift.
    expect(clampShift(200, 520, 1024)).toBe(0);
    // Wider than the space: pinned to the left margin.
    expect(clampShift(100, 500, 390)).toBe(-84);
  });
});

describe("InspectorButton", () => {
  const open = () => {
    render(
      <InspectorButton label="How investment gain is calculated" title="Investment gain" rows={[{ key: "a", label: "Opening value", value: "£1,000" }]}>
        Long evidence text.
      </InspectorButton>
    );
    const trigger = screen.getByRole("button", { name: "How investment gain is calculated" });
    fireEvent.click(trigger);
    return trigger;
  };

  it("opens a labelled dialog that takes focus and scrolls when long", () => {
    open();
    const dialog = screen.getByRole("dialog", { name: "How investment gain is calculated" });
    expect(dialog).toHaveFocus();
    expect(dialog).toHaveClass("inspector-panel");
    expect(screen.getByText("Investment gain")).toBeInTheDocument();
  });

  it("closes with its Close button and returns focus to the trigger", () => {
    const trigger = open();
    fireEvent.click(screen.getByRole("button", { name: /^Close/ }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });

  it("closes with Escape and returns focus to the trigger", () => {
    const trigger = open();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it("keeps the 18px glyph with a 44px hit area", () => {
    const trigger = open();
    expect(trigger).toHaveClass("h-[18px]", "w-[18px]", "before:-inset-[13px]");
  });
});

describe("row detail button", () => {
  it("as a cell of its own, is itself a 44px target", () => {
    render(<RowDetailButton cell label="Exact figures for 2025" open={false} onToggle={() => {}} controls="x" />);
    expect(screen.getByRole("button", { name: "Exact figures for 2025" })).toHaveClass("h-11", "w-11");
  });
});
