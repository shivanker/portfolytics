// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReviewTable } from "@/components/listings/ReviewTable";
import { ROW_PENCE } from "@/lib/listings/fixtures";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

afterEach(cleanup);

function renderRow() {
  return render(
    <ReviewTable
      rows={[ROW_PENCE]}
      caption="Want a look: 1 instrument"
      actions
      openToken={null}
      busy={{}}
      saved={new Set()}
      panelIdOf={(token) => `panel-${token}`}
      renderPanel={() => null}
      onToggle={() => {}}
      onConfirm={() => {}}
      registerTrigger={() => {}}
    />
  );
}

describe("a review row at phone width", () => {
  it("hides the evidence and action columns on phones and wraps them under the identity in a row of their own", () => {
    const { container } = renderRow();
    const main = container.querySelector('tr[data-token="tok-harbourline"]')!;
    const phone = container.querySelector('tr[data-phone-row="tok-harbourline"]')!;
    expect(main.querySelector('[data-cell="evidence"]')).toHaveClass("max-sm:hidden");
    expect(main.querySelector('[data-cell="actions"]')).toHaveClass("max-sm:hidden");
    expect(phone).toHaveClass("sm:hidden");
    const cell = phone.querySelector("td")!;
    // The pinned first column's 152px cap does not apply to the full-width phone cell.
    expect(cell).toHaveAttribute("colspan", "4");
    expect(cell).toHaveClass("max-sm:!static", "max-sm:!max-w-none");
    expect(within(cell as HTMLElement).getByText(/one of them is probably in pence/)).toBeInTheDocument();
    expect(within(cell as HTMLElement).getByRole("button", { name: /^Change listing/ })).toBeInTheDocument();
    expect(screen.getByRole("table")).toHaveClass("data-table", "is-flush", "pin-first");
  });

  it("matches the recorded row markup", () => {
    const { container } = renderRow();
    const rows = [...container.querySelectorAll("tbody tr")].map((row) => row.outerHTML).join("\n");
    expect(rows).toMatchSnapshot();
  });
});
