// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

// The view's queries read encrypted rows through the vault, so this page test stubs the view
// at the module boundary with what the plaintext queries used to return and checks what the
// page asks for and renders. The scoping of the queries themselves is covered against
// Postgres in tests/integration/transaction-filter.test.ts and transactions-event.test.ts.
const db = vi.hoisted(() => ({
  findMany: vi.fn(),
  txFindFirst: vi.fn(),
  accountFindFirst: vi.fn(),
  vault: { userId: "user-1" }
}));

vi.mock("@/lib/security/auth", () => ({
  requirePageSession: async () => ({ user: { id: "user-1", email: "dev@example.test", baseCurrency: "GBP" }, vault: db.vault })
}));
vi.mock("@/components/Nav", () => ({ Nav: () => <nav>nav</nav> }));
vi.mock("@/lib/prisma", () => ({ prisma: { marker: "prisma" } }));
vi.mock("@/lib/ledger/transaction-filter", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/ledger/transaction-filter")>();
  type Filter = { instrumentToken: string | null; accountId: string | null };
  // The plaintext queries' behaviour, as the page's previous mocks described it.
  const loadTransactionsView = async (_prisma: unknown, vault: { userId: string }, filter: Filter, eventId: string | null) => {
    const where = { userId: vault.userId, ...(filter.instrumentToken ? { instrumentIndex: filter.instrumentToken } : {}), ...(filter.accountId ? { accountId: filter.accountId } : {}) };
    const transactions = await db.findMany({ where });
    const event = eventId ? await db.txFindFirst({ where: { id: eventId, userId: vault.userId } }) : null;
    const instrumentRow = filter.instrumentToken ? await db.txFindFirst({ where: { userId: vault.userId, instrumentIndex: filter.instrumentToken } }) : null;
    const accountRow = filter.accountId ? await db.accountFindFirst({ where: { id: filter.accountId, userId: vault.userId } }) : null;
    const instrumentName = instrumentRow?.instrument ? `${instrumentRow.instrument.name}${instrumentRow.instrument.symbol ? ` (${instrumentRow.instrument.symbol})` : ""}` : null;
    return {
      filter: {
        active: filter.instrumentToken !== null || filter.accountId !== null,
        instrument: filter.instrumentToken ? { token: filter.instrumentToken, label: instrumentName ?? "An instrument you have no transactions in" } : null,
        account: filter.accountId ? { id: filter.accountId, label: accountRow?.name ?? "An account that is not yours" } : null
      },
      transactions,
      event,
      eventListed: event !== null && transactions.some((t: { id: string }) => t.id === event.id),
      eventMissing: eventId !== null && event === null
    };
  };
  return { ...actual, loadTransactionsView: vi.fn(loadTransactionsView) };
});

import TransactionsPage from "@/app/transactions/page";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

/** A synthetic instrument token (22 base64url characters). */
const TOKEN = "TokExampleCorpAbcdef12";
const row = { id: "tx-1", tradeDate: new Date("2025-02-10T12:00:00Z"), type: "BUY", amount: "-200", currency: "GBP", source: "CSV", account: { name: "Example ISA" }, instrument: { name: "Example Corp" } };

describe("Transactions page filter", () => {
  it("narrows to the user's holding and account, with a visible chip and a clear-filter link", async () => {
    db.findMany.mockResolvedValue([row]);
    db.txFindFirst.mockResolvedValue({ instrument: { name: "Example Corp", symbol: "EXC" } });
    db.accountFindFirst.mockResolvedValue({ name: "Example ISA" });
    // The holding is named by the user's instrument token (review finding 12).
    render(await TransactionsPage({ searchParams: Promise.resolve({ instrument: TOKEN, accountId: "acc-1" }) }));
    const { loadTransactionsView } = await import("@/lib/ledger/transaction-filter");
    expect(loadTransactionsView).toHaveBeenCalledWith({ marker: "prisma" }, db.vault, { instrumentToken: TOKEN, accountId: "acc-1" }, null);
    expect(db.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { userId: "user-1", instrumentIndex: TOKEN, accountId: "acc-1" } }));
    const chip = screen.getByRole("group", { name: "Active filter" });
    expect(within(chip).getByText("Example Corp (EXC)")).toBeInTheDocument();
    expect(within(chip).getByText("Example ISA")).toBeInTheDocument();
    expect(within(chip).getByRole("link", { name: "Clear filter" })).toHaveAttribute("href", "/transactions");
  });

  it("shows every transaction of the user without a filter, and no chip", async () => {
    db.findMany.mockResolvedValue([row]);
    render(await TransactionsPage({ searchParams: Promise.resolve({}) }));
    expect(db.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { userId: "user-1" } }));
    expect(screen.queryByRole("group", { name: "Active filter" })).not.toBeInTheDocument();
  });

  it("shows a selected event older than the newest 500 with its date, account and source", async () => {
    const newer = Array.from({ length: 500 }, (_, i) => ({ ...row, id: `tx-new-${i}` }));
    const old = { ...row, id: "tx-old", tradeDate: new Date("2019-03-04T12:00:00Z"), source: "MANUAL", externalId: "ext-77", account: { name: "Old GIA" }, instrument: { name: "Old Corp", symbol: "OLD" } };
    db.findMany.mockResolvedValue(newer);
    db.txFindFirst.mockImplementation(async ({ where }: { where: { id?: string; userId: string } }) => (where.id === "tx-old" && where.userId === "user-1" ? old : null));
    render(await TransactionsPage({ searchParams: Promise.resolve({ event: "tx-old" }) }));
    expect(db.txFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "tx-old", userId: "user-1" } }));
    const panel = screen.getByRole("region", { name: "Selected ledger event" });
    expect(within(panel).getByText("Old GIA")).toBeInTheDocument();
    expect(within(panel).getByText("Manual entry")).toBeInTheDocument();
    expect(within(panel).getByText("ext-77")).toBeInTheDocument();
    expect(within(panel).getByText(/4 Mar 2019/)).toBeInTheDocument();
    expect(within(panel).getByText("It is not among the 500 most recent rows listed below.")).toBeInTheDocument();
  });

  it("highlights a selected event that is in the list, and reveals nothing for another user's event", async () => {
    db.findMany.mockResolvedValue([row]);
    db.txFindFirst.mockImplementation(async ({ where }: { where: { id?: string } }) => (where.id === "tx-1" ? row : null));
    render(await TransactionsPage({ searchParams: Promise.resolve({ event: "tx-1" }) }));
    expect(screen.getByText("It is highlighted in the list below.")).toBeInTheDocument();
    expect(screen.getAllByRole("row").find((r) => r.getAttribute("aria-current") === "true")).toBeDefined();
    cleanup();
    db.txFindFirst.mockResolvedValue(null);
    render(await TransactionsPage({ searchParams: Promise.resolve({ event: "someone-elses" }) }));
    expect(screen.queryByRole("region", { name: "Selected ledger event" })).not.toBeInTheDocument();
    expect(screen.getByText("No event with that reference in your ledger.")).toBeInTheDocument();
  });

  it("matches nothing for another user's ids and does not reveal their names", async () => {
    db.findMany.mockResolvedValue([]);
    db.txFindFirst.mockResolvedValue(null);
    db.accountFindFirst.mockResolvedValue(null);
    render(await TransactionsPage({ searchParams: Promise.resolve({ instrument: "OtherUsersTokenAbcde12", accountId: "other-acc" }) }));
    expect(screen.getByText("No transactions match this filter.")).toBeInTheDocument();
    expect(screen.getByText("An account that is not yours")).toBeInTheDocument();
  });
});
