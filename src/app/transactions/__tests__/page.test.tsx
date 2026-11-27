// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  findMany: vi.fn(),
  txFindFirst: vi.fn(),
  accountFindFirst: vi.fn()
}));

vi.mock("@/lib/security/auth", () => ({ requireUser: async () => ({ id: "user-1", email: "dev@example.test", baseCurrency: "GBP" }) }));
vi.mock("@/components/Nav", () => ({ Nav: () => <nav>nav</nav> }));
vi.mock("@/lib/prisma", () => ({
  prisma: { transaction: { findMany: db.findMany, findFirst: db.txFindFirst }, account: { findFirst: db.accountFindFirst } }
}));

import TransactionsPage from "@/app/transactions/page";

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const row = { id: "tx-1", tradeDate: new Date("2025-02-10T12:00:00Z"), type: "BUY", amount: "-200", currency: "GBP", source: "CSV", account: { name: "Example ISA" }, instrument: { name: "Example Corp" } };

describe("Transactions page filter", () => {
  it("narrows to the user's holding and account, with a visible chip and a clear-filter link", async () => {
    db.findMany.mockResolvedValue([row]);
    db.txFindFirst.mockResolvedValue({ instrument: { name: "Example Corp", symbol: "EXC" } });
    db.accountFindFirst.mockResolvedValue({ name: "Example ISA" });
    render(await TransactionsPage({ searchParams: Promise.resolve({ instrumentId: "ins-1", accountId: "acc-1" }) }));
    expect(db.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { userId: "user-1", instrumentId: "ins-1", accountId: "acc-1" } }));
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
    const old = { ...row, id: "tx-old", tradeDate: new Date("2019-03-04T12:00:00Z"), source: "SNAPTRADE", externalId: "ext-77", account: { name: "Old GIA" }, instrument: { name: "Old Corp", symbol: "OLD" } };
    db.findMany.mockResolvedValue(newer);
    db.txFindFirst.mockImplementation(async ({ where }: { where: { id?: string; userId: string } }) => (where.id === "tx-old" && where.userId === "user-1" ? old : null));
    render(await TransactionsPage({ searchParams: Promise.resolve({ event: "tx-old" }) }));
    expect(db.txFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "tx-old", userId: "user-1" } }));
    const panel = screen.getByRole("region", { name: "Selected ledger event" });
    expect(within(panel).getByText("Old GIA")).toBeInTheDocument();
    expect(within(panel).getByText("SnapTrade sync")).toBeInTheDocument();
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
    render(await TransactionsPage({ searchParams: Promise.resolve({ instrumentId: "other-ins", accountId: "other-acc" }) }));
    expect(screen.getByText("No transactions match this filter.")).toBeInTheDocument();
    expect(screen.getByText("An account that is not yours")).toBeInTheDocument();
  });
});
