// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DiscardImportButton } from "@/components/DiscardImportButton";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

afterEach(() => {
  cleanup();
  refresh.mockClear();
});

describe("DiscardImportButton", () => {
  it("asks before discarding, posts to the discard route, and refreshes", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ id: "batch-1", status: "DISCARDED" }), { status: 200 }));
    render(<DiscardImportButton batchId="batch-1" fetchImpl={fetchImpl as unknown as typeof fetch} />);
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(screen.getByText(/Delete this preview and its uploaded file\? The ledger is not changed\./)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Keep" }));
    expect(fetchImpl).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    expect(fetchImpl).toHaveBeenCalledWith("/api/imports/batch-1/discard", { method: "POST" });
  });

  it("shows the server's refusal and does not refresh", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ error: "A committed import is removed by rolling it back." }), { status: 409 }));
    render(<DiscardImportButton batchId="batch-2" fetchImpl={fetchImpl as unknown as typeof fetch} />);
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("rolling it back");
    expect(refresh).not.toHaveBeenCalled();
  });
});
