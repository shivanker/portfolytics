"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

type AccountOption = {
  id: string;
  name: string;
  currency: string | null;
};

type InstrumentOption = {
  id: string;
  name: string;
  symbol: string | null;
};

type PositionRow = {
  id: string;
  instrumentId: string;
  quantity: string;
  marketValue: string;
  currency: string;
};

type CashRow = {
  id: string;
  currency: string;
  balance: string;
};

function rowId() {
  return crypto.randomUUID();
}

export function ManualSnapshotForm({
  accounts,
  instruments,
}: {
  accounts: AccountOption[];
  instruments: InstrumentOption[];
}) {
  const router = useRouter();
  const [accountId, setAccountId] = useState(accounts[0]?.id ?? "");
  const [asOf, setAsOf] = useState("");
  const [positionsComplete, setPositionsComplete] = useState(false);
  const [cashComplete, setCashComplete] = useState(false);
  const [positions, setPositions] = useState<PositionRow[]>([]);
  const [cashBalances, setCashBalances] = useState<CashRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const account = accounts.find((option) => option.id === accountId);

  function addPosition() {
    setPositions((rows) => [
      ...rows,
      {
        id: rowId(),
        instrumentId: instruments[0]?.id ?? "",
        quantity: "",
        marketValue: "",
        currency: account?.currency ?? "",
      },
    ]);
  }

  function addCashBalance() {
    setCashBalances((rows) => [
      ...rows,
      {
        id: rowId(),
        currency: account?.currency ?? "GBP",
        balance: "",
      },
    ]);
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);
    setMessage(null);
    if (!positionsComplete && !cashComplete) {
      setError("Mark at least one snapshot domain as complete.");
      return;
    }

    const timestamp = new Date(asOf);
    if (Number.isNaN(timestamp.getTime())) {
      setError("Choose a valid snapshot date and time.");
      return;
    }

    const payload: {
      asOf: string;
      positions?: Array<{
        instrumentId: string;
        quantity: string;
        marketValue?: string;
        currency?: string;
      }>;
      cashBalances?: Array<{ currency: string; balance: string }>;
    } = { asOf: timestamp.toISOString() };
    if (positionsComplete) {
      payload.positions = positions.map((position) => ({
        instrumentId: position.instrumentId,
        quantity: position.quantity,
        ...(position.marketValue ? { marketValue: position.marketValue } : {}),
        ...(position.currency ? { currency: position.currency } : {}),
      }));
    }
    if (cashComplete) {
      payload.cashBalances = cashBalances.map((cash) => ({
        currency: cash.currency,
        balance: cash.balance,
      }));
    }

    setLoading(true);
    try {
      const response = await fetch(
        `/api/accounts/${encodeURIComponent(accountId)}/snapshots/manual`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        },
      );
      const body = (await response.json()) as {
        error?: string;
        rawPayloadId?: string;
        counts?: { positions: number; cashBalances: number };
      };
      if (!response.ok) {
        setError(body.error ?? "Could not store broker evidence");
        return;
      }
      setMessage(
        `Stored ${body.counts?.positions ?? 0} position and ${body.counts?.cashBalances ?? 0} cash rows. Raw evidence: ${body.rawPayloadId}.`,
      );
      router.refresh();
    } catch {
      setError("Could not reach the server");
    } finally {
      setLoading(false);
    }
  }

  return (
    <section className="rounded-lg border border-line bg-panel p-5">
      <h2 className="text-lg font-semibold">Manual broker evidence</h2>
      <p className="mt-2 text-sm text-slate-600">
        Record a complete broker-reported position or cash set, then run
        reconciliation separately. Decimal values must be entered exactly as text.
      </p>
      <form className="mt-5 space-y-5" onSubmit={submit}>
        <div className="grid gap-4 md:grid-cols-2">
          <label className="text-sm font-medium">
            Account
            <select
              className="mt-1 w-full rounded border-line"
              disabled={!accounts.length}
              onChange={(event) => setAccountId(event.target.value)}
              required
              value={accountId}
            >
              {accounts.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.name}
                </option>
              ))}
            </select>
          </label>
          <label className="text-sm font-medium">
            Broker snapshot time
            <input
              className="mt-1 w-full rounded border-line"
              onChange={(event) => setAsOf(event.target.value)}
              required
              type="datetime-local"
              value={asOf}
            />
          </label>
        </div>

        <fieldset className="rounded border border-line p-4">
          <label className="flex items-center gap-2 text-sm font-medium">
            <input
              checked={positionsComplete}
              onChange={(event) => setPositionsComplete(event.target.checked)}
              type="checkbox"
            />
            Positions are complete for this account and time
          </label>
          {positionsComplete ? (
            <div className="mt-4 space-y-3">
              {positions.map((position, index) => (
                <div className="grid gap-3 rounded bg-paper p-3 md:grid-cols-5" key={position.id}>
                  <label className="text-xs font-medium md:col-span-2">
                    Instrument
                    <select
                      className="mt-1 w-full rounded border-line"
                      onChange={(event) =>
                        setPositions((rows) =>
                          rows.map((row) =>
                            row.id === position.id
                              ? { ...row, instrumentId: event.target.value }
                              : row,
                          ),
                        )
                      }
                      required
                      value={position.instrumentId}
                    >
                      {instruments.map((instrument) => (
                        <option key={instrument.id} value={instrument.id}>
                          {instrument.symbol
                            ? `${instrument.symbol} — ${instrument.name}`
                            : instrument.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="text-xs font-medium">
                    Quantity
                    <input
                      className="mt-1 w-full rounded border-line"
                      inputMode="decimal"
                      onChange={(event) =>
                        setPositions((rows) =>
                          rows.map((row) =>
                            row.id === position.id
                              ? { ...row, quantity: event.target.value }
                              : row,
                          ),
                        )
                      }
                      required
                      value={position.quantity}
                    />
                  </label>
                  <label className="text-xs font-medium">
                    Market value
                    <input
                      className="mt-1 w-full rounded border-line"
                      inputMode="decimal"
                      onChange={(event) =>
                        setPositions((rows) =>
                          rows.map((row) =>
                            row.id === position.id
                              ? { ...row, marketValue: event.target.value }
                              : row,
                          ),
                        )
                      }
                      value={position.marketValue}
                    />
                  </label>
                  <div className="flex items-end gap-2">
                    <label className="min-w-0 flex-1 text-xs font-medium">
                      Currency
                      <input
                        className="mt-1 w-full rounded border-line uppercase"
                        maxLength={3}
                        onChange={(event) =>
                          setPositions((rows) =>
                            rows.map((row) =>
                              row.id === position.id
                                ? { ...row, currency: event.target.value }
                                : row,
                            ),
                          )
                        }
                        value={position.currency}
                      />
                    </label>
                    <button
                      className="rounded border border-line px-3 py-2 text-xs"
                      onClick={() =>
                        setPositions((rows) =>
                          rows.filter((row) => row.id !== position.id),
                        )
                      }
                      type="button"
                    >
                      Remove {index + 1}
                    </button>
                  </div>
                </div>
              ))}
              <button
                className="rounded border border-line px-3 py-2 text-sm disabled:opacity-60"
                disabled={!instruments.length}
                onClick={addPosition}
                type="button"
              >
                Add position
              </button>
              {!positions.length ? (
                <p className="text-xs text-slate-500">
                  An empty complete set means the broker reports no positions.
                </p>
              ) : null}
              {!instruments.length ? (
                <p className="text-xs text-slate-500">
                  Import a transaction before selecting its canonical instrument.
                </p>
              ) : null}
            </div>
          ) : null}
        </fieldset>

        <fieldset className="rounded border border-line p-4">
          <label className="flex items-center gap-2 text-sm font-medium">
            <input
              checked={cashComplete}
              onChange={(event) => setCashComplete(event.target.checked)}
              type="checkbox"
            />
            Cash balances are complete for this account and time
          </label>
          {cashComplete ? (
            <div className="mt-4 space-y-3">
              {cashBalances.map((cash, index) => (
                <div className="grid gap-3 rounded bg-paper p-3 md:grid-cols-3" key={cash.id}>
                  <label className="text-xs font-medium">
                    Currency
                    <input
                      className="mt-1 w-full rounded border-line uppercase"
                      maxLength={3}
                      onChange={(event) =>
                        setCashBalances((rows) =>
                          rows.map((row) =>
                            row.id === cash.id
                              ? { ...row, currency: event.target.value }
                              : row,
                          ),
                        )
                      }
                      required
                      value={cash.currency}
                    />
                  </label>
                  <label className="text-xs font-medium">
                    Balance
                    <input
                      className="mt-1 w-full rounded border-line"
                      inputMode="decimal"
                      onChange={(event) =>
                        setCashBalances((rows) =>
                          rows.map((row) =>
                            row.id === cash.id
                              ? { ...row, balance: event.target.value }
                              : row,
                          ),
                        )
                      }
                      required
                      value={cash.balance}
                    />
                  </label>
                  <div className="flex items-end">
                    <button
                      className="rounded border border-line px-3 py-2 text-xs"
                      onClick={() =>
                        setCashBalances((rows) =>
                          rows.filter((row) => row.id !== cash.id),
                        )
                      }
                      type="button"
                    >
                      Remove {index + 1}
                    </button>
                  </div>
                </div>
              ))}
              <button
                className="rounded border border-line px-3 py-2 text-sm"
                onClick={addCashBalance}
                type="button"
              >
                Add cash balance
              </button>
              {!cashBalances.length ? (
                <p className="text-xs text-slate-500">
                  An empty complete set means the broker reports no cash balances.
                </p>
              ) : null}
            </div>
          ) : null}
        </fieldset>

        <button
          className="focus-ring rounded bg-teal px-4 py-2 font-medium text-white disabled:opacity-60"
          disabled={loading || !accounts.length}
          type="submit"
        >
          {loading ? "Storing evidence..." : "Store broker evidence"}
        </button>
      </form>
      {message ? (
        <p className="mt-4 break-words rounded bg-emerald-50 p-3 text-sm text-emerald-800">
          {message}
        </p>
      ) : null}
      {error ? (
        <p className="mt-4 rounded bg-red-50 p-3 text-sm text-red-700">{error}</p>
      ) : null}
    </section>
  );
}
