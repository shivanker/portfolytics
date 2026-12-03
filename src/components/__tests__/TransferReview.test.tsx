// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAX_SELECTED_TRANSFERS, recordedNotice, TransferReview } from "@/components/TransferReview";
import type { TransferLinkView, TransferSection, TransferSuggestionView } from "@/lib/ledger/transfer-section";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

afterEach(() => {
  cleanup();
  refresh.mockClear();
  vi.unstubAllGlobals();
});

/** Synthetic suggestions: each its own two rows. */
function suggestion(i: number, amount = "100.00"): TransferSuggestionView {
  return {
    outTransactionId: `out-${i}`,
    inTransactionId: `in-${i}`,
    out: { date: "2025-03-03", account: "Account A", amount, currency: "USD", settled: { amount, currency: "USD" } },
    in: { date: "2025-03-05", account: "Account B", amount, currency: "USD", settled: { amount, currency: "USD" } },
    currency: "USD",
    amount,
    daysApart: 2,
    preferred: true,
    alternatives: 0
  };
}

function link(over: Partial<TransferLinkView> = {}): TransferLinkView {
  return {
    id: "link-1",
    out: { date: "2025-03-03", account: "Account A", amount: "640.00", currency: "USD", settled: { amount: "640.00", currency: "USD" } },
    in: { date: "2025-03-05", account: "Account B", amount: "640.00", currency: "USD", settled: { amount: "640.00", currency: "USD" } },
    currency: "USD",
    amount: "640.00",
    status: "APPLIED",
    problem: null,
    ...over
  };
}

function section(over: Partial<TransferSection> = {}): TransferSection {
  return { suggestions: [], toReview: 0, suggestionCount: 0, links: [], linkCount: 0, notApplied: 0, pending: 0, dismissed: 0, ...over };
}

describe("TransferReview", () => {
  it("lets at most a request's worth of pairs be selected, and approves them in one request", async () => {
    const suggestions = Array.from({ length: MAX_SELECTED_TRANSFERS + 20 }, (_, i) => suggestion(i));
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ afterChange: { valuation: { status: "BUILT" } } }), { status: 200 }));
    vi.stubGlobal("fetch", fetchImpl);
    render(<TransferReview section={section({ suggestions, toReview: suggestions.length, suggestionCount: suggestions.length })} />);
    const boxes = screen.getAllByRole("checkbox");
    for (const box of boxes.slice(0, MAX_SELECTED_TRANSFERS)) fireEvent.click(box);
    expect(screen.getByText(`At most ${MAX_SELECTED_TRANSFERS} at a time.`)).toBeInTheDocument();
    // The rest cannot be selected; a selected one can still be cleared.
    for (const box of boxes.slice(MAX_SELECTED_TRANSFERS)) expect(box).toBeDisabled();
    expect(boxes[0]).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: `Approve selected (${MAX_SELECTED_TRANSFERS})` }));
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    const body = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)) as { approve: unknown[] };
    expect(body.approve).toHaveLength(MAX_SELECTED_TRANSFERS);
  }, 20_000); // renders more rows than one request takes: slow on a loaded machine

  it("shows amounts exactly, so two different amounts never look the same", () => {
    render(<TransferReview section={section({ suggestions: [suggestion(1, "100.004"), suggestion(2, "100.00")], toReview: 2, suggestionCount: 2 })} />);
    expect(screen.getByLabelText("Select US$100.004 from Account A to Account B")).toBeInTheDocument();
    expect(screen.getByLabelText("Select US$100.00 from Account A to Account B")).toBeInTheDocument();
  });

  it("shows each side's own amount and currency when a link's rows disagree, and each link's status", () => {
    const changed = link({
      id: "link-2",
      in: { date: "2025-03-05", account: "Account B", amount: "604.00", currency: "USD", settled: { amount: "604.00", currency: "USD" } },
      currency: null,
      amount: null,
      status: "NOT_APPLIED",
      problem: "The two rows' amounts no longer match."
    });
    render(<TransferReview section={section({ links: [changed, link({ id: "link-3", status: "PENDING" }), link()], linkCount: 3, notApplied: 1, pending: 1 })} />);
    const rows = screen.getAllByRole("row").slice(-3);
    expect(within(rows[0]!).getByText(/US\$640\.00 out/)).toBeInTheDocument();
    expect(within(rows[0]!).getByText("US$604.00 in")).toBeInTheDocument();
    expect(within(rows[0]!).getByText(/Not applied: The two rows' amounts no longer match\./)).toBeInTheDocument();
    expect(within(rows[1]!).getByText("Recorded, valuation pending")).toBeInTheDocument();
    expect(within(rows[2]!).getByText("Applied")).toBeInTheDocument();
    expect(screen.getByText(/1 recorded transfer is not in the figures yet/)).toBeInTheDocument();
  });

  it("shows each leg's settled cash, with what the row states, when the rows settled differently", () => {
    // Both rows state USD 640; the deposit was converted at a broker's rate and settled GBP 512.
    const converted = link({
      id: "link-4",
      in: { date: "2025-03-05", account: "Account B", amount: "640.00", currency: "USD", settled: { amount: "512.00", currency: "GBP" } },
      currency: null,
      amount: null,
      status: "NOT_APPLIED",
      problem: "The two rows state the same amount, but one was converted at a broker's rate."
    });
    render(<TransferReview section={section({ links: [converted], linkCount: 1, notApplied: 1 })} />);
    const [row] = screen.getAllByRole("row").slice(-1);
    expect(within(row!).getByText(/US\$640\.00 out/)).toBeInTheDocument();
    expect(within(row!).getByText(/£512\.00 in/)).toBeInTheDocument();
    expect(within(row!).getByText("stated as US$640.00")).toBeInTheDocument();
    // A leg that settled what it states shows no second figure.
    expect(within(row!).getAllByText(/stated as/)).toHaveLength(1);
  });

  it("says so when the decisions are recorded but the valuation was not rebuilt", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ afterChange: { valuation: { status: "BUSY" } } }), { status: 200 })));
    render(<TransferReview section={section({ suggestions: [suggestion(1)], toReview: 1, suggestionCount: 1 })} />);
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(await screen.findByRole("status")).toHaveTextContent("The valuation is being rebuilt");
  });
});

describe("recordedNotice", () => {
  it("is silent only when the rebuild included the change", () => {
    expect(recordedNotice({ afterChange: { valuation: { status: "BUILT" } } })).toBeNull();
    expect(recordedNotice({ afterChange: { valuation: { status: "SKIPPED_UNCHANGED" } } })).toBeNull();
    expect(recordedNotice({ afterChange: { valuation: { status: "BUSY" } } })).toMatch(/being rebuilt/);
    expect(recordedNotice({ afterChange: { valuation: { status: "FAILED" } } })).toMatch(/could not be rebuilt/);
    expect(recordedNotice({})).toMatch(/could not be rebuilt/);
  });
});
