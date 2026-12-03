/**
 * Interactive Brokers activity statements (CSV). The parser is `src/lib/import/ibkr-statement.ts`;
 * this adapter gives it the registry's shape.
 *
 * - Detection: the first record is `Statement,Header,Field Name,Field Value` and the file has
 *   `Statement,Data,Title,Activity Statement`.
 * - Account: named by the file (`Account Information` → `Account`), so no choice is needed. The
 *   ledger account key is `ibkr:num:<account>`; the account currency is the statement's base
 *   currency.
 * - Self-check: opening cash plus the staged rows against the Cash Report's ending cash in every
 *   currency, and opening quantities plus the staged trades against Open Positions. A statement
 *   with neither figure could not be checked, which is reported as a problem, never a pass.
 * - Evidence: the Open Positions summary rows (stocks, funds, and options, an option in contracts
 *   times its multiplier) and the Cash Report's ending cash, as of the end of the statement's last
 *   day in the statement's zone; each only when the statement states it whole (every row read).
 * - Opening balances: the Cash Report's starting cash and the Mark-to-Market prior quantities,
 *   each complete only when the statement states it whole.
 * - Instruments: known by Interactive Brokers' contract id (the `ibkr` conid alias), which survives
 *   a ticker rename; a fund also by its ISIN; an option by its conid, named from its underlying,
 *   expiry, strike, and right (its statement symbol is not a ticker and is never sent to a price
 *   provider, and its description never reaches the catalogue). See
 *   `docs/importers/interactive-brokers.md`.
 * - Time zone: the statement writes trade times on a wall clock without naming the zone. They are
 *   read in `options.timeZone`, by default US Eastern (Interactive Brokers' default); the user can
 *   choose another, the preview states the zone used, and the batch records it. A trade's id uses
 *   the wall-clock time as written, so a different zone changes its instant, not its identity.
 */
import { decimalString } from "@/lib/import/formats/values";
import { IBKR_DEFAULT_TIME_ZONE, IBKR_STATEMENT_PROVIDER, isTimeZone, parseIbkrStatement } from "@/lib/import/ibkr-statement";
import { ledgerAccountKey } from "@/lib/ledger/accounts";
import type { CanonicalAccount } from "@/lib/ledger/types";
import { StatementFormatError, type FormatOptions, type ParsedStatement, type SelfCheck, type StatementFormat } from "./types";

export const IBKR_INSTITUTION = "ibkr";

function firstRecord(content: string): string {
  const text = content.startsWith("﻿") ? content.slice(1) : content;
  const end = text.search(/\r?\n/);
  return (end === -1 ? text : text.slice(0, end)).trim();
}

export const ibkrActivityStatement: StatementFormat = {
  id: "ibkr-activity-statement",
  label: "Interactive Brokers activity statement (CSV)",
  provider: IBKR_STATEMENT_PROVIDER,
  identifiesAccount: true,
  institutionSlug: IBKR_INSTITUTION,
  defaultTimeZone: IBKR_DEFAULT_TIME_ZONE,

  detect(content) {
    if (firstRecord(content) !== "Statement,Header,Field Name,Field Value") return null;
    if (!/^Statement,Data,Title,Activity Statement\s*$/m.test(content.slice(0, 4096))) return null;
    return { confidence: "certain", reason: "The file starts with an Interactive Brokers activity statement header." };
  },

  parse(content, options: FormatOptions): ParsedStatement {
    const accountNumber = /^Account Information,Data,Account,("?)([^",\r\n]+)\1\s*$/m.exec(content)?.[2]?.trim();
    if (!accountNumber) throw new StatementFormatError("The statement does not name its account.");
    const account: CanonicalAccount = {
      institutionSlug: IBKR_INSTITUTION,
      durableKey: `num:${accountNumber}`,
      name: `Interactive Brokers ${accountNumber}`,
      accountType: options.accountType,
      brokerAccountRef: accountNumber
    };
    const timeZone = options.timeZone ?? IBKR_DEFAULT_TIME_ZONE;
    if (!isTimeZone(timeZone)) throw new StatementFormatError(`"${timeZone}" is not a time zone this importer knows. Choose the zone the statement's times are written in.`);
    let result;
    try {
      result = parseIbkrStatement(content, { account, timeZone });
    } catch (error) {
      throw new StatementFormatError(error instanceof Error ? error.message : "The statement could not be read.");
    }
    account.currency = result.statement.baseCurrency;
    const accountKey = ledgerAccountKey(account);

    const check = (transactions: Parameters<typeof result.check>[0]): SelfCheck => {
      const outcome = result.check(transactions);
      const figures = [
        ...outcome.cash.map((line) => ({
          kind: "cash" as const,
          accountKey,
          label: line.currency,
          opening: line.starting,
          computed: line.computed,
          reported: line.reported,
          ok: line.stated && line.computed.minus(line.reported).abs().lt("0.000001")
        })),
        ...outcome.positions.map((line) => ({
          kind: "position" as const,
          accountKey,
          label: line.symbol,
          opening: line.prior,
          computed: line.computed,
          reported: line.reported,
          ok: line.computed.eq(line.reported)
        }))
      ];
      // Disagreeing figures are in `figures` (each with its numbers); the rest are problems of their own.
      return { passed: outcome.problems.length === 0, figures, problems: outcome.otherProblems };
    };

    // Each position names its instrument exactly as the statement's ledger rows do, so both resolve to one instrument.
    const positions = result.openPositions.complete
      ? result.openPositions.rows.map((row) => ({
          instrument: row.instrument,
          quantity: decimalString(row.quantity),
          marketValue: row.value === null ? null : decimalString(row.value),
          currency: row.currency
        }))
      : null;
    const cash = result.endingCash ? result.endingCash.map((line) => ({ currency: line.currency, balance: decimalString(line.balance) })) : null;
    const notes = [
      ...Object.entries(result.ignored).map(([reason, count]) => `${count} ${reason} are not separate ledger rows.`),
      ...result.unknownColumns.map((column) => `Column not read: ${column}.`)
    ];
    const missing = [result.openPositions.note, cash ? undefined : result.endingCashNote].filter(Boolean);

    return {
      format: "ibkr-activity-statement",
      accounts: [account],
      transactions: result.transactions,
      heldOut: result.heldOut.map((row) => ({ location: `${row.section}, row ${row.row}`, reason: row.reason, text: row.text })),
      notes,
      period: { from: result.statement.from, to: result.statement.to },
      evidence: positions || cash ? [{ account, asOf: result.asOf, positions, cash, ...(missing.length ? { note: missing.join(" ") } : {}) }] : [],
      periodTotals: result.periodTotals,
      opening: [
        {
          accountKey,
          hasCash: result.cash.some((line) => !line.starting.isZero()),
          hasPositions: result.positions.some((line) => !line.prior.isZero())
        }
      ],
      openingBalances: [
        {
          accountKey,
          cash: result.openingCash.lines.map((line) => ({ currency: line.currency, balance: decimalString(line.balance) })),
          cashComplete: result.openingCash.complete,
          positions: result.openingPositions.flatMap((line) => (line.instrument ? [{ label: line.symbol, instrument: line.instrument, quantity: decimalString(line.quantity) }] : [])),
          // Complete only when the statement states its whole opening and every instrument in it can be named.
          positionsComplete: result.openingComplete && result.openingPositions.every((line) => line.instrument !== null)
        }
      ],
      check
    };
  }
};
