// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountWrapperList, type WrapperAccount } from "@/components/settings/AccountWrapperList";
import { AnalyticsSettingsForm } from "@/components/settings/AnalyticsSettingsForm";
import { draftFor, linkAction, MarketDataPanel } from "@/components/settings/MarketDataPanel";
import { SecuritySettings } from "@/components/settings/SecuritySettings";
import { normaliseLinks, parseThresholdPercent, settingsBody, thresholdToPercent, validateListingSymbol } from "@/components/settings/settings-api";

const nav = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => nav, usePathname: () => "/settings", useSearchParams: () => new URLSearchParams() }));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function json(status: number, body: unknown = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}
const call = (fetchImpl: ReturnType<typeof vi.fn>, i = 0) => fetchImpl.mock.calls[i] as unknown as [string, RequestInit];

const accounts: WrapperAccount[] = [
  { id: "acc-t212", name: "Trading 212", broker: "Trading 212", accountType: "OTHER", archived: false, currency: "GBP" },
  { id: "acc-old", name: "Old GIA", broker: "Interactive Brokers", accountType: "GIA", archived: true, currency: null }
];

describe("account wrapper select", () => {
  it("shows one labelled select per account with its current wrapper and saves only after a change", async () => {
    const fetchImpl = vi.fn(async () => json(200, { account: { id: "acc-t212", accountType: "ISA" } }));
    render(<AccountWrapperList accounts={accounts} fetchImpl={fetchImpl} />);
    const select = screen.getByLabelText("Trading 212") as HTMLSelectElement;
    expect(select.value).toBe("OTHER");
    expect((screen.getByLabelText("Old GIA") as HTMLSelectElement).value).toBe("GIA");
    expect(screen.getByText("Interactive Brokers · Closed")).toBeInTheDocument();
    const save = screen.getByRole("button", { name: "Save wrapper for Trading 212" });
    expect(save).toBeDisabled();
    fireEvent.change(select, { target: { value: "ISA" } });
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await waitFor(() => expect(screen.getByText("Saved as ISA. Valuations regroup at the next check.")).toBeInTheDocument());
    const [url, init] = call(fetchImpl);
    expect(url).toBe("/api/accounts/acc-t212");
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body as string)).toEqual({ accountType: "ISA" });
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    expect(save).toBeDisabled();
  });

  it("keeps the chosen wrapper on failure and retries", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(json(500, { error: "boom" })).mockResolvedValueOnce(json(200));
    render(<AccountWrapperList accounts={accounts} fetchImpl={fetchImpl} />);
    fireEvent.change(screen.getByLabelText("Trading 212"), { target: { value: "PENSION" } });
    fireEvent.click(screen.getByRole("button", { name: "Save wrapper for Trading 212" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t save the wrapper. Try again.");
    expect((screen.getByLabelText("Trading 212") as HTMLSelectElement).value).toBe("PENSION");
    expect(screen.getByRole("button", { name: "Save wrapper for Trading 212" })).toHaveTextContent("Retry");
    fireEvent.click(screen.getByRole("button", { name: "Save wrapper for Trading 212" }));
    await waitFor(() => expect(screen.getByText(/Saved as Pension/)).toBeInTheDocument());
    expect(JSON.parse(call(fetchImpl, 1)[1].body as string)).toEqual({ accountType: "PENSION" });
  });

  it("explains a 404 and a network failure", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(json(404, { error: "Account not found" })).mockRejectedValueOnce(new TypeError("offline"));
    render(<AccountWrapperList accounts={accounts} fetchImpl={fetchImpl} />);
    fireEvent.change(screen.getByLabelText("Old GIA"), { target: { value: "ISA" } });
    fireEvent.click(screen.getByRole("button", { name: "Save wrapper for Old GIA" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("This account no longer exists or isn’t yours. Reload the page.");
    fireEvent.click(screen.getByRole("button", { name: "Save wrapper for Old GIA" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Couldn’t reach Portfolytics"));
  });

  it("says when there are no accounts", () => {
    render(<AccountWrapperList accounts={[]} fetchImpl={vi.fn()} />);
    expect(screen.getByText(/No accounts yet/)).toBeInTheDocument();
  });
});

const benchmarks = [
  { code: "FTSE_ALL_WORLD", name: "FTSE All-World (VWRP)", symbol: "VWRP.L" },
  { code: "SP500", name: "S&P 500 (VUAG)", symbol: "VUAG.L" }
];
const initial = { defaultBenchmark: "FTSE_ALL_WORLD", thresholdPercent: "10", timeZone: "Europe/London" };
const zones = ["Europe/London", "America/New_York", "UTC"];

describe("analytics settings", () => {
  it("sends only the changed fields, with the threshold as a fraction", async () => {
    const fetchImpl = vi.fn(async () => json(200, {}));
    render(<AnalyticsSettingsForm benchmarks={benchmarks} initial={initial} timeZones={zones} fetchImpl={fetchImpl} />);
    const save = screen.getByRole("button", { name: "Save analytics settings" });
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Default benchmark"), { target: { value: "SP500" } });
    fireEvent.change(screen.getByLabelText("Concentration threshold"), { target: { value: "12.5" } });
    fireEvent.click(save);
    await waitFor(() => expect(screen.getByText("Saved. Analytics pages use the new settings.")).toBeInTheDocument());
    const [url, init] = call(fetchImpl);
    expect(url).toBe("/api/analytics/settings");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body as string)).toEqual({ defaultBenchmark: "SP500", concentrationThreshold: 0.125 });
    expect(nav.refresh).toHaveBeenCalled();
    expect(save).toBeDisabled();
  });

  it("warns that a time-zone change rebuilds valuations", async () => {
    const fetchImpl = vi.fn(async () => json(200, {}));
    render(<AnalyticsSettingsForm benchmarks={benchmarks} initial={initial} timeZones={zones} fetchImpl={fetchImpl} />);
    fireEvent.change(screen.getByLabelText("Time zone"), { target: { value: "America/New_York" } });
    fireEvent.click(screen.getByRole("button", { name: "Save analytics settings" }));
    await waitFor(() => expect(screen.getByText(/rebuild with the new time zone/)).toBeInTheDocument());
    expect(JSON.parse(call(fetchImpl)[1].body as string)).toEqual({ timeZone: "America/New_York" });
  });

  it("rejects an invalid threshold without calling the server", () => {
    const fetchImpl = vi.fn();
    render(<AnalyticsSettingsForm benchmarks={benchmarks} initial={initial} timeZones={zones} fetchImpl={fetchImpl} />);
    const input = screen.getByLabelText("Concentration threshold");
    fireEvent.change(input, { target: { value: "150" } });
    fireEvent.click(screen.getByRole("button", { name: "Save analytics settings" }));
    expect(screen.getByText("Choose a threshold above 0% and at most 100%.")).toBeInTheDocument();
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("keeps the choices and explains when the settings route is missing", async () => {
    const fetchImpl = vi.fn(async () => json(404, { error: "Not Found" }));
    render(<AnalyticsSettingsForm benchmarks={benchmarks} initial={initial} timeZones={zones} fetchImpl={fetchImpl} />);
    fireEvent.change(screen.getByLabelText("Default benchmark"), { target: { value: "SP500" } });
    fireEvent.click(screen.getByRole("button", { name: "Save analytics settings" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Analytics settings can’t be saved on this server yet.");
    expect((screen.getByLabelText("Default benchmark") as HTMLSelectElement).value).toBe("SP500");
    expect(screen.getByRole("button", { name: "Save analytics settings" })).toBeEnabled();
  });
});

const links = {
  links: [
    { instrumentId: "ins-vwrp", name: "Vanguard FTSE All-World", symbol: "VWRP", status: "RESOLVED", marketSymbol: { symbol: "VWRP.L" }, method: "exchange_suffix", checkedAt: "2026-11-20T06:00:00.000Z" },
    { instrumentId: "ins-fund", name: "Acme pension fund", symbol: null, status: "UNRESOLVED", marketSymbol: null, method: null, checkedAt: "2026-11-19T06:00:00.000Z", note: "No listing found" }
  ]
};

describe("market-data panel", () => {
  it("lists link status and saves a manual listing", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(json(200, links)).mockResolvedValueOnce(json(200, {})).mockResolvedValueOnce(json(200, links));
    render(<MarketDataPanel fetchImpl={fetchImpl} />);
    const table = await screen.findByRole("region", { name: "Market-data links" });
    const rows = within(table).getAllByRole("row").slice(1);
    expect(rows[0]).toHaveTextContent("Acme pension fund");
    expect(rows[0]).toHaveTextContent("Unresolved");
    expect(rows[0]).toHaveTextContent("No listing found");
    expect(rows[1]).toHaveTextContent("VWRP.L");
    fireEvent.change(screen.getByLabelText("Instrument"), { target: { value: "ins-fund" } });
    fireEvent.change(screen.getByLabelText("Listing symbol"), { target: { value: " AVIV.L " } });
    fireEvent.click(screen.getByRole("button", { name: "Save link" }));
    await waitFor(() => expect(screen.getByText("Acme pension fund is now linked to AVIV.L.")).toBeInTheDocument());
    const [url, init] = call(fetchImpl, 1);
    // The instrument goes in the body, never the URL (review finding 12).
    expect(url).toBe("/api/market-data/links");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body as string)).toEqual({ instrumentId: "ins-fund", symbol: "AVIV.L" });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("marks an instrument as having no market data", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(json(200, links)).mockResolvedValueOnce(json(200, {})).mockResolvedValueOnce(json(200, links));
    render(<MarketDataPanel fetchImpl={fetchImpl} />);
    await screen.findByRole("region", { name: "Market-data links" });
    fireEvent.click(screen.getByLabelText("No market data"));
    expect(screen.getByLabelText("Listing symbol")).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Mark as no market data" }));
    await waitFor(() => expect(screen.getByText(/uses fallback pricing/)).toBeInTheDocument());
    expect(JSON.parse(call(fetchImpl, 1)[1].body as string)).toEqual({ instrumentId: "ins-fund", noMarketData: true });
  });

  it("validates the symbol as it is typed and keeps Save disabled until it is valid", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(json(200, links));
    render(<MarketDataPanel fetchImpl={fetchImpl} />);
    await screen.findByRole("region", { name: "Market-data links" });
    fireEvent.change(screen.getByLabelText("Listing symbol"), { target: { value: "VWRP L; drop" } });
    expect(screen.getByRole("alert")).toHaveTextContent("Use letters, digits");
    expect(screen.getByLabelText("Listing symbol")).toHaveAttribute("aria-invalid", "true");
    const save = screen.getByRole("button", { name: "Save link" });
    expect(save).toBeDisabled();
    fireEvent.click(save);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("starts the form from the selected instrument: a draft for one instrument never carries to another (review item 12)", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(json(200, links)).mockResolvedValueOnce(json(200, {})).mockResolvedValueOnce(json(200, links));
    render(<MarketDataPanel fetchImpl={fetchImpl} />);
    await screen.findByRole("region", { name: "Market-data links" });
    const instrument = screen.getByLabelText("Instrument") as HTMLSelectElement;
    const field = screen.getByLabelText("Listing symbol") as HTMLInputElement;
    // The first instrument (Acme, unresolved) has no listing: empty field, nothing to save.
    expect(instrument.value).toBe("ins-fund");
    expect(field.value).toBe("");
    expect(field).toHaveAttribute("placeholder", "e.g. VWRP.L");
    expect(screen.getByRole("button", { name: "Save link" })).toBeDisabled();
    // Type a symbol for Acme and choose "No market data", then switch to Vanguard.
    fireEvent.change(field, { target: { value: "AVIV.L" } });
    fireEvent.click(screen.getByLabelText("No market data"));
    fireEvent.change(instrument, { target: { value: "ins-vwrp" } });
    // Vanguard's own pricing, not Acme's draft.
    expect(field.value).toBe("VWRP.L");
    expect(screen.getByLabelText("Link to a listing")).toBeChecked();
    expect(screen.getByText(/Vanguard FTSE All-World is priced from VWRP\.L/)).toBeInTheDocument();
    // Keeping the automatic match is an intentional pin, labelled as such.
    expect(screen.getByText(/Saving keeps this listing even if the automatic match changes later\./)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Pin as manual override" })).toBeEnabled();
    fireEvent.change(field, { target: { value: "VWRA.L" } });
    const save = screen.getByRole("button", { name: "Save link" });
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await waitFor(() => expect(screen.getByText("Vanguard FTSE All-World is now linked to VWRA.L.")).toBeInTheDocument());
    const [url, init] = call(fetchImpl, 1);
    expect(url).toBe("/api/market-data/links");
    expect(JSON.parse(init.body as string)).toEqual({ instrumentId: "ins-vwrp", symbol: "VWRA.L" });
  });

  it("enables Save only for a change: nothing for an unchanged manual link or an existing no-data mark", () => {
    const manual = { instrumentId: "i", name: "X", ledgerSymbol: null, status: "MANUAL", listing: "ABC.L", method: "manual", checkedAt: null, note: null };
    expect(linkAction(manual, "symbol", "abc.l")).toEqual({ kind: "none" });
    expect(linkAction(manual, "symbol", "ABD.L")).toEqual({ kind: "link", symbol: "ABD.L" });
    expect(linkAction({ ...manual, status: "RESOLVED", method: "ledger_symbol" }, "symbol", "ABC.L")).toEqual({ kind: "pin", symbol: "ABC.L" });
    expect(linkAction({ ...manual, status: "NO_MARKET_DATA", listing: null }, "none", "")).toEqual({ kind: "none" });
    expect(linkAction(manual, "none", "")).toEqual({ kind: "noData" });
    expect(linkAction(manual, "symbol", "  ")).toEqual({ kind: "invalid", message: null });
    expect(draftFor({ ...manual, status: "NO_MARKET_DATA", listing: null })).toEqual({ mode: "none", symbol: "" });
    expect(draftFor(manual)).toEqual({ mode: "symbol", symbol: "ABC.L" });
  });

  it("prints how each link was found in words", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(json(200, { links: [{ ...links.links[0], method: "ledger_symbol" }, { ...links.links[1], status: "MANUAL", method: "manual", marketSymbol: { symbol: "AVIV.L" } }] }));
    render(<MarketDataPanel fetchImpl={fetchImpl} />);
    const table = await screen.findByRole("region", { name: "Market-data links" });
    expect(within(table).getByText("Ledger symbol")).toBeInTheDocument();
    expect(within(table).getByText("Manual override")).toBeInTheDocument();
  });

  it("shows a missing route or a network failure with Retry", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(json(404, { error: "Not Found" })).mockRejectedValueOnce(new TypeError("offline")).mockResolvedValueOnce(json(200, []));
    render(<MarketDataPanel fetchImpl={fetchImpl} />);
    expect(await screen.findByText("The market-data service isn’t available on this server yet.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText(/Couldn’t reach Portfolytics/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("No instruments have been checked for market data yet.")).toBeInTheDocument();
  });

  it("refuses non-admins with a plain message", async () => {
    render(<MarketDataPanel fetchImpl={vi.fn(async () => json(403, { error: "Forbidden" }))} />);
    expect(await screen.findByText("Only an administrator can change this.")).toBeInTheDocument();
  });
});

describe("settings helpers", () => {
  it("parses thresholds in percent and converts stored fractions", () => {
    expect(parseThresholdPercent("10")).toEqual({ ok: true, fraction: 0.1 });
    expect(parseThresholdPercent(" 12.5 ")).toEqual({ ok: true, fraction: 0.125 });
    expect(parseThresholdPercent("0").ok).toBe(false);
    expect(parseThresholdPercent("10.123").ok).toBe(false);
    expect(parseThresholdPercent("ten").ok).toBe(false);
    expect(thresholdToPercent("0.100000")).toBe("10");
    expect(thresholdToPercent("0.125")).toBe("12.5");
  });

  it("builds a settings body from changed fields only", () => {
    expect(settingsBody(initial, initial)).toEqual({ ok: true, body: {} });
    expect(settingsBody(initial, { ...initial, thresholdPercent: "10.0" })).toEqual({ ok: true, body: {} });
    expect(settingsBody(initial, { ...initial, timeZone: "Not/AZone" })).toMatchObject({ ok: false, field: "timeZone" });
  });

  it("normalises link payload variants and skips rows without an instrument", () => {
    const rows = normaliseLinks([
      { instrumentId: "b", name: "Beta", marketSymbol: "BETA.L", status: "MANUAL" },
      { instrument: { id: "a", name: "Alpha", symbol: "ALP" }, listingSymbol: "ALP.L" },
      { name: "No id" },
      null
    ]);
    expect(rows).toEqual([
      { instrumentId: "a", name: "Alpha", ledgerSymbol: "ALP", status: "NONE", listing: "ALP.L", method: null, checkedAt: null, note: null },
      { instrumentId: "b", name: "Beta", ledgerSymbol: null, status: "MANUAL", listing: "BETA.L", method: null, checkedAt: null, note: null }
    ]);
    expect(normaliseLinks({ unexpected: true })).toEqual([]);
    // The shape the links route returns: link fields and the listing are nested.
    expect(
      normaliseLinks({
        links: [
          {
            instrumentId: "ins-1",
            name: "Vanguard FTSE All-World",
            symbol: "VWRP",
            link: { status: "RESOLVED", method: "EXCHANGE_SUFFIX", note: null, checkedAt: "2026-11-21T00:10:00.000Z" },
            listing: { symbol: "VWRP.L", quoteCurrency: "GBP" }
          },
          { instrumentId: "ins-2", name: "Unlinked fund", symbol: null, link: null, listing: null }
        ]
      })
    ).toEqual([
      { instrumentId: "ins-2", name: "Unlinked fund", ledgerSymbol: null, status: "NONE", listing: null, method: null, checkedAt: null, note: null },
      {
        instrumentId: "ins-1",
        name: "Vanguard FTSE All-World",
        ledgerSymbol: "VWRP",
        status: "RESOLVED",
        listing: "VWRP.L",
        method: "EXCHANGE_SUFFIX",
        checkedAt: "2026-11-21T00:10:00.000Z",
        note: null
      }
    ]);
    expect(validateListingSymbol("^FTSE")).toEqual({ ok: true, symbol: "^FTSE" });
    expect(validateListingSymbol("GBPUSD=X").ok).toBe(true);
  });
});

// Review finding 3: Settings issues a new recovery code, shown once, confirmed by typing it back.
describe("security settings: a new recovery code", () => {
  const CODE = "ABCD-EFGH-JKMN-PQRS-TVWX-YZ01-2345-6789";

  it("re-checks the password, shows the code once, and closes only after it is typed back", async () => {
    const fetchImpl = vi.fn(async () => json(200, { recoveryCode: CODE }));
    render(<SecuritySettings debugUntil={null} fetchImpl={fetchImpl as unknown as typeof fetch} />);
    const form = screen.getByRole("form", { name: "New recovery code" });
    fireEvent.change(within(form).getByLabelText("Current password"), { target: { value: "synthetic passphrase alpha" } });
    fireEvent.click(within(form).getByRole("button", { name: "Issue a new code" }));
    expect(await screen.findByLabelText("Recovery code")).toHaveTextContent(CODE);
    const [url, init] = call(fetchImpl);
    expect(url).toBe("/api/auth/recovery-code");
    expect(JSON.parse(String(init.body))).toEqual({ currentPassword: "synthetic passphrase alpha" });

    const proceed = screen.getByRole("button", { name: "Continue" });
    expect(proceed).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/type the last two groups of the code/), { target: { value: "2345-6789" } });
    fireEvent.click(proceed);
    expect(await screen.findByText(/New recovery code saved. The old one no longer works./)).toBeInTheDocument();
    expect(screen.queryByLabelText("Recovery code")).toBeNull();
    expect(nav.push).not.toHaveBeenCalled();
  });

  it("shows a wrong password and sends nothing without one", async () => {
    const fetchImpl = vi.fn(async () => json(400, { error: "Your current password is not correct." }));
    render(<SecuritySettings debugUntil={null} fetchImpl={fetchImpl as unknown as typeof fetch} />);
    const form = screen.getByRole("form", { name: "New recovery code" });
    fireEvent.click(within(form).getByRole("button", { name: "Issue a new code" }));
    expect(await within(form).findByRole("alert")).toHaveTextContent("Enter your current password.");
    expect(fetchImpl).not.toHaveBeenCalled();
    fireEvent.change(within(form).getByLabelText("Current password"), { target: { value: "synthetic wrong passphrase" } });
    fireEvent.click(within(form).getByRole("button", { name: "Issue a new code" }));
    expect(await within(form).findByText("Your current password is not correct.")).toBeInTheDocument();
    expect(screen.queryByLabelText("Recovery code")).toBeNull();
  });
});
