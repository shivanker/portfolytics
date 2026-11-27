// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SnapTradeForm } from "@/components/SnapTradeForm";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));
beforeEach(() => {
  refresh.mockReset();
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
    ok: true, redirectURI: "https://connect.snaptrade.com/test-portal"
  }))));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function fillCredentials() {
  fireEvent.change(screen.getByLabelText("Client ID"), { target: { value: "personal-client" } });
  fireEvent.change(screen.getByLabelText("Consumer key"), { target: { value: "personal-secret" } });
}

describe("SnapTrade onboarding", () => {
  it("submits Personal mode explicitly and opens the verified portal while clearing secrets", async () => {
    render(<SnapTradeForm configured={false} authMode="PERSONAL" />);
    expect(screen.getByLabelText("SnapTrade account type")).toHaveValue("PERSONAL");
    fillCredentials();
    fireEvent.click(screen.getByRole("button", { name: "Save encrypted credentials" }));
    expect(await screen.findByRole("link", { name: "Open SnapTrade portal" })).toHaveAttribute("href", "https://connect.snaptrade.com/test-portal");
    const [url, init] = vi.mocked(fetch).mock.calls[0];
    expect(url).toBe("/api/snaptrade/credentials");
    expect(JSON.parse(String(init?.body))).toEqual({ authMode: "PERSONAL", clientId: "personal-client", consumerKey: "personal-secret" });
    expect(screen.getByLabelText("Consumer key")).toHaveValue("");
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("retains Commercial mode for an existing connection", async () => {
    render(<SnapTradeForm configured authMode="COMMERCIAL" />);
    expect(screen.getByLabelText("SnapTrade account type")).toBeDisabled();
    fillCredentials();
    fireEvent.click(screen.getByRole("button", { name: "Save encrypted credentials" }));
    await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    expect(JSON.parse(String(vi.mocked(fetch).mock.calls[0][1]?.body)).authMode).toBe("COMMERCIAL");
  });

  it("keeps rejected credentials editable and restores the save button after a network failure", async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new Error("network unavailable"));
    render(<SnapTradeForm configured={false} authMode="PERSONAL" />);
    fillCredentials();
    fireEvent.click(screen.getByRole("button", { name: "Save encrypted credentials" }));
    expect(await screen.findByText("Could not reach Portfolytics. Please try saving again.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save encrypted credentials" })).toBeEnabled();
    expect(screen.getByLabelText("Consumer key")).toHaveValue("personal-secret");
    expect(refresh).not.toHaveBeenCalled();
    expect(screen.queryByRole("link", { name: "Open SnapTrade portal" })).not.toBeInTheDocument();
  });
});
