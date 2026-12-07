// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { gunzipSync } from "node:zlib";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ImportForm, PREPARE_MAX_MS } from "@/components/ImportForm";
import type { StatementPreview } from "@/lib/import/statements";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

/** Synthetic preview of a statement whose rows do not reproduce its GBP cash. */
const PREVIEW: StatementPreview = {
  id: "batch-1",
  status: "STAGED",
  fileName: "statement.csv",
  format: { id: "ibkr-activity-statement", label: "Interactive Brokers activity statement (CSV)", reason: "test" },
  period: { from: "2025-02-01", to: "2025-06-30" },
  timeZone: "America/New_York",
  accounts: [{ name: "Test account", institution: "Interactive Brokers", accountType: "GIA", currency: "GBP", status: "existing", accountId: "acc-1" }],
  counts: { rows: 2, new: 1, duplicate: 1, conflict: 0, invalid: 0, heldOut: 1 },
  rows: [
    { rowNumber: 1, disposition: "NEW", date: "2025-04-02T04:00:00.000Z", type: "DEPOSIT", account: "Test account", instrument: null, quantity: null, price: null, priceCurrency: null, amount: "1000.000000000001", currency: "GBP", description: "Transfer", messages: [] }
  ],
  heldOut: [{ location: "Cash Report (a total for the whole period)", reason: "Overlaps a statement already imported.", text: "Sales Tax: -1 GBP" }],
  selfCheck: {
    passed: false,
    figures: [
      { kind: "cash", account: "Test account", label: "USD", opening: "999", computed: "1111.875", reported: "1111.875", difference: "0", ok: true },
      { kind: "cash", account: "Test account", label: "GBP", opening: "3495", computed: "3997.3", reported: "3996.3", difference: "1", ok: false }
    ],
    problems: []
  },
  evidence: [{ account: "Test account", asOf: "2025-07-01T03:59:59.000Z", positions: 2, cash: [{ currency: "GBP", balance: "3996.3" }], disposition: "NEW", note: null, reason: null }],
  notes: [],
  warnings: []
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  refresh.mockReset();
  fetchMock = vi.fn(async (url: string) => {
    if (url === "/api/imports/preview") return json(PREVIEW);
    if (url === "/api/imports/batch-1/commit") return json({ insertedCount: 1, duplicateCount: 1, conflictCount: 0, evidence: { stored: 1, duplicate: 0, conflict: 0 } });
    return json({ status: "DONE", instrumentsPending: 0, listingsPending: 0 });
  });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function preview() {
  render(<ImportForm accounts={[{ id: "acc-1", name: "Test account", institutionSlug: "ibkr", institution: "Interactive Brokers", currency: "GBP" }]} institutions={[{ slug: "trading212", name: "Trading 212" }]} baseCurrency="GBP" />);
  const input = screen.getByLabelText("File") as HTMLInputElement;
  const file = new File(["Date,Action,Amount\n2025-04-02,Deposit,1000\n"], "statement.csv", { type: "text/csv" });
  // jsdom's File has no stream(); give it the bytes the browser would stream.
  Object.defineProperty(file, "stream", { value: () => new Response("Date,Action,Amount\n2025-04-02,Deposit,1000\n").body });
  fireEvent.change(input, { target: { files: [file] } });
  // jsdom validates `required` against its own (empty) file list on a click, so submit directly.
  fireEvent.submit(screen.getByRole("button", { name: "Preview import" }).closest("form")!);
  await screen.findByTestId("import-preview");
}

describe("ImportForm", () => {
  it("sends the file gzipped with its name, and shows the figure that disagrees, exactly as given", async () => {
    await preview();
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const body = init.body as FormData;
    expect(body.get("fileName")).toBe("statement.csv");
    expect(body.get("accountMode")).toBe("existing");
    expect(body.get("accountId")).toBe("acc-1");
    const gz = await new Promise<Buffer>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(Buffer.from(reader.result as ArrayBuffer));
      reader.readAsArrayBuffer(body.get("file") as Blob);
    });
    expect(gunzipSync(gz).toString("utf8")).toBe("Date,Action,Amount\n2025-04-02,Deposit,1000\n");

    expect(screen.getByText(/do not reproduce the statement's own totals/)).toBeInTheDocument();
    const row = screen.getByText("GBP cash").closest("tr")!;
    expect(row).toHaveTextContent("3997.3");
    expect(row).toHaveTextContent("3996.3");
    expect(row).toHaveTextContent("DISAGREES");
    // Decimal strings are shown as given, never through a float.
    expect(screen.getByText(/1000\.000000000001/)).toBeInTheDocument();
    expect(screen.getByText("Overlaps a statement already imported.")).toBeInTheDocument();
  });

  it("sends the statement's time zone and shows the zone the preview used (review 2, finding 10)", async () => {
    await preview();
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect((init.body as FormData).get("timeZone")).toBe("America/New_York");
    expect(screen.getByText("Times read in America/New_York.")).toBeInTheDocument();
  });

  it("commits a failed self-check only after the user confirms, and says so in the request", async () => {
    await preview();
    const commit = screen.getByRole("button", { name: "Commit 1 new row" });
    expect(commit).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox"));
    expect(commit).toBeEnabled();
    fireEvent.click(commit);
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    const call = fetchMock.mock.calls.find(([url]) => url === "/api/imports/batch-1/commit") as [string, RequestInit];
    expect(JSON.parse(String(call[1].body))).toEqual({ acceptSelfCheckFailure: true });
    expect(await screen.findByText(/1 new rows added/)).toBeInTheDocument();
  });

  it("refuses a file above the inflated limit without uploading it", async () => {
    render(<ImportForm accounts={[]} institutions={[]} baseCurrency="GBP" />);
    const file = new File(["x"], "huge.csv");
    Object.defineProperty(file, "size", { value: 17 * 1024 * 1024 });
    fireEvent.change(screen.getByLabelText("File"), { target: { files: [file] } });
    fireEvent.submit(screen.getByRole("button", { name: "Preview import" }).closest("form")!);
    expect(await screen.findByText(/larger than 16 MB/)).toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("ImportForm after a commit (WP32 phase 1)", () => {
  const LEAVE = "Your rows are saved. You can leave this page: the search for market prices for 12 new instruments carries on when you open Overview or Instrument prices, or now if you stay.";

  /** A commit answering `marketData`, with prepare calls held until the test answers them. */
  function serve(marketData: unknown) {
    const prepares: Array<(response: Response) => void> = [];
    fetchMock = vi.fn((url: string) => {
      if (url === "/api/imports/preview") return Promise.resolve(json(PREVIEW));
      if (url === "/api/imports/batch-1/commit")
        return Promise.resolve(json({ insertedCount: 1, duplicateCount: 1, conflictCount: 0, evidence: { stored: 1, duplicate: 0, conflict: 0 }, afterCommit: { marketData, valuation: { status: "BUILT", runId: "run-1" } } }));
      if (url === "/api/market-data/prepare") return new Promise<Response>((resolve) => prepares.push(resolve));
      return Promise.resolve(json({ status: "DONE" }));
    });
    vi.stubGlobal("fetch", fetchMock);
    return prepares;
  }

  async function commitIt() {
    await preview();
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Commit 1 new row" }));
    expect(await screen.findByText(/1 new rows added/)).toBeInTheDocument();
  }

  it("says the user can leave while instruments are pending, and drops it once the loop ends", async () => {
    const prepares = serve({ status: "ON_NEXT_VISIT", instrumentsPending: 12 });
    await commitIt();
    expect(screen.getByTestId("import-leave-note")).toHaveTextContent(LEAVE);
    await waitFor(() => expect(prepares).toHaveLength(1));
    prepares[0](json({ status: "DONE", instrumentsPending: 0, listingsPending: 0 }));
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    expect(screen.queryByTestId("import-leave-note")).not.toBeInTheDocument();
  });

  it("says one new instrument in the singular", async () => {
    serve({ status: "ON_NEXT_VISIT", instrumentsPending: 1 });
    await commitIt();
    expect(screen.getByTestId("import-leave-note")).toHaveTextContent("the search for market prices for 1 new instrument carries on when you open Overview or Instrument prices");
  });

  it.each([
    ["no instrument pending", { status: "NOTHING_TO_DO", instrumentsPending: 0 }],
    ["market data off", { status: "DISABLED", instrumentsPending: 0 }],
    ["a count that failed", { status: "FAILED" }],
    ["an answer without a count", undefined]
  ])("says nothing about leaving with %s", async (_name, marketData) => {
    const prepares = serve(marketData);
    await commitIt();
    await waitFor(() => expect(prepares).toHaveLength(1));
    expect(screen.queryByTestId("import-leave-note")).not.toBeInTheDocument();
    expect(screen.queryByText(/You can leave this page/)).not.toBeInTheDocument();
  });

  it("bounds the prepare loop by five minutes, not by a number of calls", async () => {
    expect(PREPARE_MAX_MS).toBe(5 * 60_000);
    let clock = Date.now();
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
    onTestFinished(() => now.mockRestore());
    let calls = 0;
    fetchMock = vi.fn(async (url: string) => {
      if (url === "/api/imports/preview") return json(PREVIEW);
      if (url === "/api/imports/batch-1/commit") return json({ insertedCount: 1, duplicateCount: 1, conflictCount: 0, evidence: { stored: 1, duplicate: 0, conflict: 0 }, afterCommit: { marketData: { status: "ON_NEXT_VISIT", instrumentsPending: 3 } } });
      if (url === "/api/market-data/prepare") {
        calls += 1;
        // Each call takes two minutes of the five.
        clock += 2 * 60_000;
        return json({ status: "WORKING", instrumentsPending: 3, listingsPending: 0 });
      }
      return json({ status: "DONE" });
    });
    vi.stubGlobal("fetch", fetchMock);
    await commitIt();
    await waitFor(() => expect(refresh).toHaveBeenCalled());
    // Calls start at 0, 2, and 4 minutes; none starts at 6.
    expect(calls).toBe(3);
  });

  it("gives up waiting for the call in flight at the time bound", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ["setTimeout", "clearTimeout"] });
    try {
      let aborted = false;
      fetchMock = vi.fn((url: string, init?: RequestInit) => {
        if (url === "/api/imports/preview") return Promise.resolve(json(PREVIEW));
        if (url === "/api/imports/batch-1/commit") return Promise.resolve(json({ insertedCount: 1, duplicateCount: 1, conflictCount: 0, evidence: { stored: 1, duplicate: 0, conflict: 0 }, afterCommit: { marketData: { status: "ON_NEXT_VISIT", instrumentsPending: 2 } } }));
        if (url === "/api/market-data/prepare")
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              aborted = true;
              reject(new DOMException("aborted", "AbortError"));
            });
          });
        return Promise.resolve(json({ status: "DONE" }));
      });
      vi.stubGlobal("fetch", fetchMock);
      await commitIt();
      await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => url === "/api/market-data/prepare")).toBe(true));
      expect(refresh).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(PREPARE_MAX_MS);
      await waitFor(() => expect(refresh).toHaveBeenCalled());
      expect(aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
