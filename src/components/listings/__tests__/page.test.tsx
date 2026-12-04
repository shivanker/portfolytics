// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const H = vi.hoisted(() => ({ load: vi.fn(), logError: vi.fn() }));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/instruments",
  useSearchParams: () => new URLSearchParams()
}));
vi.mock("@/components/Nav", () => ({ Nav: () => <nav aria-label="Main" /> }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/security/auth", () => ({
  requirePageSession: async () => ({ user: { id: "user-1", email: "owner@example.test", role: "USER", baseCurrency: "GBP", debugUntil: null }, vault: {} })
}));
vi.mock("@/lib/listings/review", () => ({ loadInstrumentReview: H.load }));
vi.mock("@/lib/log", () => ({ log: { error: H.logError }, safeError: (error: unknown) => ({ type: error instanceof Error ? error.name : "unknown" }) }));

import InstrumentsPage from "@/app/instruments/page";
import { demoInstrumentReview } from "@/lib/listings/fixtures";

afterEach(() => {
  cleanup();
  H.load.mockReset();
  H.logError.mockReset();
});

describe("/instruments", () => {
  it("renders the page with its title and subtitle", async () => {
    H.load.mockResolvedValue(demoInstrumentReview);
    render(await InstrumentsPage());
    expect(screen.getByRole("heading", { level: 1, name: "Instrument prices" })).toBeInTheDocument();
    expect(screen.getByText("Which market listing prices each of your instruments. Your choices apply to your portfolio only.")).toBeInTheDocument();
    expect(screen.getByRole("table")).toBeInTheDocument();
  });

  it("says a failed load in words with Retry, and logs it without its message", async () => {
    H.load.mockRejectedValue(new Error("canary-secret-detail"));
    render(await InstrumentsPage());
    expect(screen.getByText("Couldn’t load instrument prices")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(H.logError).toHaveBeenCalledWith("analytics.page_failed", { page: "instruments", userId: "user-1", error: { type: "Error" } });
    expect(document.body.textContent).not.toContain("canary-secret-detail");
  });
});
