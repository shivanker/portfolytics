// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { demoDiversification } from "@/lib/analytics/fixtures/demo";
import { ClassificationEditor } from "@/components/analytics/diversification/ClassificationEditor";
import { DiversificationProvider } from "@/components/analytics/diversification/DiversificationState";
import { changedFields, invalidFields } from "@/components/analytics/diversification/classification-api";

const nav = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => nav,
  usePathname: () => "/diversification",
  useSearchParams: () => new URLSearchParams()
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  window.history.replaceState(null, "", "/");
});

const rows = demoDiversification.classifications;
const options = demoDiversification.classificationOptions;
const msft = rows.find((r) => r.instrumentId === "demo-ins-msft")!;
const wgef = rows.find((r) => r.instrumentId === "demo-ins-wgef")!; // has an override

function json(status: number, body: unknown = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function editor(fetchImpl: typeof fetch, edit: string | null = msft.instrumentId) {
  return render(
    <DiversificationProvider
      dimension="sector"
      slices={demoDiversification.breakdowns.sector}
      initial={{ slice: null, colour: "category", edit }}
      info={{ linkQuery: "", accountNames: {}, total: demoDiversification.total, complete: true, unpricedCount: 0 }}
    >
      <ClassificationEditor rows={rows} options={options} error={null} fetchImpl={fetchImpl} />
    </DiversificationProvider>
  );
}

const sector = () => screen.getByLabelText("Sector") as HTMLSelectElement;
const save = () => screen.getByRole("button", { name: "Save classification" });

describe("classification editor", () => {
  it("opens on the requested instrument with current values, sources and no unsaved changes", () => {
    editor(vi.fn());
    expect(document.getElementById("classification-editor")).toHaveAttribute("open");
    expect((screen.getByLabelText("Instrument") as HTMLSelectElement).value).toBe(msft.instrumentId);
    expect(sector().value).toBe(msft.resolved.sector.value);
    expect(screen.getByText("Information technology", { selector: "span" })).toBeInTheDocument();
    expect(save()).toBeDisabled();
    expect(screen.getByRole("button", { name: "Use supplied classification" })).toBeDisabled();
  });

  it("shows before and after values for the draft and sends only the changed fields with the version", async () => {
    const fetchImpl = vi.fn(async () => json(200, { overrideUpdatedAt: "2026-11-21T10:00:00.000Z" }));
    editor(fetchImpl);
    fireEvent.change(sector(), { target: { value: "DIVERSIFIED" } });
    const pending = screen.getByText(/Unsaved changes for Microsoft/).parentElement!;
    expect(pending).toHaveTextContent(/Sector: Information technology →\s*to\s*Diversified/);
    expect(save()).toBeEnabled();
    fireEvent.click(save());
    await waitFor(() => expect(screen.getByText("Saved")).toBeInTheDocument());
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/analytics/classifications/demo-ins-msft");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body as string)).toEqual({ sector: "DIVERSIFIED", expectedUpdatedAt: null });
    expect(init.headers).toMatchObject({ "Content-Type": "application/json", "If-None-Match": "*" });
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/21 Nov 2026, 10:00 UTC/)).toBeInTheDocument();
  });

  it("disables Save while pending", async () => {
    let resolve!: (r: Response) => void;
    const fetchImpl = vi.fn(() => new Promise<Response>((r) => (resolve = r)));
    editor(fetchImpl);
    fireEvent.change(sector(), { target: { value: "DIVERSIFIED" } });
    fireEvent.click(save());
    expect(screen.getByRole("button", { name: "Saving…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Use supplied classification" })).toBeDisabled();
    await act(async () => resolve(json(200)));
    await waitFor(() => expect(screen.getByText("Saved")).toBeInTheDocument());
  });

  it("keeps the draft on failure and retries the same request", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(json(500, { error: "internal" })).mockResolvedValueOnce(json(200));
    editor(fetchImpl);
    fireEvent.change(sector(), { target: { value: "DIVERSIFIED" } });
    fireEvent.click(save());
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Couldn’t save the classification. Your changes are kept; try again.");
    expect(sector().value).toBe("DIVERSIFIED");
    expect(nav.refresh).not.toHaveBeenCalled();
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.getByText("Saved")).toBeInTheDocument());
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(JSON.parse((fetchImpl.mock.calls[1] as unknown as [string, RequestInit])[1].body as string)).toEqual({ sector: "DIVERSIFIED", expectedUpdatedAt: null });
  });

  it("explains a missing route, a network failure and a server validation message", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(json(404, { error: "Not found" }))
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(json(400, { error: "sector must be a taxonomy value" }));
    editor(fetchImpl);
    fireEvent.change(sector(), { target: { value: "DIVERSIFIED" } });
    fireEvent.click(save());
    expect(await screen.findByRole("alert")).toHaveTextContent("Classification editing isn’t available on this server yet");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Couldn’t reach Portfolytics"));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("sector must be a taxonomy value"));
    expect(sector().value).toBe("DIVERSIFIED");
  });

  it("on a conflict reloads the effective values and keeps the draft for reapplication", async () => {
    const fetchImpl = vi.fn(async () => json(409, { error: "changed" }));
    editor(fetchImpl, wgef.instrumentId);
    fireEvent.change(sector(), { target: { value: "DIVERSIFIED" } });
    fireEvent.click(save());
    expect(await screen.findByRole("alert")).toHaveTextContent("changed elsewhere");
    const init = (fetchImpl.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(init.headers).toMatchObject({ "If-Match": `"${wgef.overrideUpdatedAt}"` });
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    expect(sector().value).toBe("DIVERSIFIED");
  });

  it("clears the override with DELETE and shows the supplied values as the result", async () => {
    const fetchImpl = vi.fn(async () => new Response(null, { status: 204 }));
    editor(fetchImpl, wgef.instrumentId);
    expect(screen.getByText(/Override last changed 2 Nov 2026, 19:21 UTC/)).toBeInTheDocument();
    expect(screen.getByText("Also clears your vehicle override.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Use supplied classification" }));
    await waitFor(() => expect(screen.getByText("Supplied classification restored")).toBeInTheDocument());
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("/api/analytics/classifications/demo-ins-wgef");
    expect(init.method).toBe("DELETE");
    expect(screen.getByText("Supplied classification restored").closest("div")).toHaveTextContent(/Asset class: Equity →\s*to\s*Unclassified/);
    expect(nav.refresh).toHaveBeenCalled();
  });

  it("keeps a separate draft per instrument when switching", () => {
    editor(vi.fn());
    fireEvent.change(sector(), { target: { value: "DIVERSIFIED" } });
    fireEvent.change(screen.getByLabelText("Instrument"), { target: { value: wgef.instrumentId } });
    expect(sector().value).toBe(wgef.resolved.sector.value);
    expect(screen.queryByText(/Unsaved changes/)).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Instrument"), { target: { value: msft.instrumentId } });
    expect(sector().value).toBe("DIVERSIFIED");
  });

  it("validates values against the option lists and builds a body of changed fields only", () => {
    const draft = { assetClass: msft.resolved.assetClass.value, sector: "DIVERSIFIED", region: msft.resolved.region.value };
    expect(changedFields(msft, draft)).toEqual({ sector: "DIVERSIFIED" });
    expect(invalidFields({ ...draft, region: "MARS" }, options)).toEqual(["region"]);
    expect(invalidFields(draft, options)).toEqual([]);
  });
});
