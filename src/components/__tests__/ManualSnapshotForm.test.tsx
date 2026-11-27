// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ManualSnapshotForm } from "@/components/ManualSnapshotForm";

const refresh = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh }),
}));

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          rawPayloadId: "raw-1",
          counts: { positions: 1, cashBalances: 1 },
        }),
        { status: 201, headers: { "Content-Type": "application/json" } },
      ),
    ),
  );
  vi.spyOn(globalThis.crypto, "randomUUID")
    .mockReturnValueOnce("00000000-0000-4000-8000-000000000001")
    .mockReturnValueOnce("00000000-0000-4000-8000-000000000002");
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  refresh.mockReset();
});

describe("ManualSnapshotForm", () => {
  it("submits only domains explicitly marked complete", async () => {
    render(
      <ManualSnapshotForm
        accounts={[{ id: "account-1", name: "Test ISA", currency: "GBP" }]}
        instruments={[
          { id: "instrument-1", name: "All-World ETF", symbol: "VWRP" },
        ]}
      />,
    );

    fireEvent.change(screen.getByLabelText("Broker snapshot time"), {
      target: { value: "2026-08-13T12:00" },
    });
    fireEvent.click(
      screen.getByLabelText("Positions are complete for this account and time"),
    );
    fireEvent.click(screen.getByRole("button", { name: "Add position" }));
    fireEvent.change(screen.getByLabelText("Quantity"), {
      target: { value: "8.125" },
    });
    fireEvent.change(screen.getByLabelText("Market value"), {
      target: { value: "812.50" },
    });
    fireEvent.click(
      screen.getByLabelText("Cash balances are complete for this account and time"),
    );
    fireEvent.click(screen.getByRole("button", { name: "Add cash balance" }));
    fireEvent.change(screen.getByLabelText("Balance"), {
      target: { value: "290.25" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Store broker evidence" }));

    await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(url).toBe("/api/accounts/account-1/snapshots/manual");
    expect(init).toMatchObject({
      method: "POST",
      headers: { "Content-Type": "application/json" },
    });
    expect(JSON.parse(String(init?.body))).toEqual({
      asOf: "2026-08-13T12:00:00.000Z",
      positions: [
        {
          instrumentId: "instrument-1",
          quantity: "8.125",
          marketValue: "812.50",
          currency: "GBP",
        },
      ],
      cashBalances: [{ currency: "GBP", balance: "290.25" }],
    });
    expect(await screen.findByText(/Raw evidence: raw-1/)).toBeInTheDocument();
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("preserves an explicitly empty domain and omits an unselected one", async () => {
    render(
      <ManualSnapshotForm
        accounts={[{ id: "account-1", name: "Test ISA", currency: "GBP" }]}
        instruments={[]}
      />,
    );

    fireEvent.change(screen.getByLabelText("Broker snapshot time"), {
      target: { value: "2026-08-13T12:00" },
    });
    fireEvent.click(
      screen.getByLabelText("Positions are complete for this account and time"),
    );
    fireEvent.click(screen.getByRole("button", { name: "Store broker evidence" }));

    await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    const [, init] = vi.mocked(fetch).mock.calls[0];
    expect(JSON.parse(String(init?.body))).toEqual({
      asOf: "2026-08-13T12:00:00.000Z",
      positions: [],
    });
  });
});
