import { z } from "zod";
import { Decimal } from "@/lib/decimal";

/**
 * Cash legs for a source without a cash record, in an account that pays nothing out.
 *
 * The rule for such a source (`AGENTS.md` "Acquisitions Without A Cash Record") funds every
 * purchase with a deposit and withdraws every sale's proceeds. In a pension that is wrong for
 * two kinds of trade, because no money leaves the plan:
 *
 *   a switch       the sale's proceeds stay in the account and pay for the purchases named
 *                  with it, so neither leg has a deposit or a withdrawal
 *   a charge sale  the units are sold to pay the provider's charge, so the proceeds leave as
 *                  a FEE, not as a WITHDRAWAL
 *
 * The source does not say which is which, so the account's profile does: it names each
 * switch trade by trade, and gives the largest sale that can be a charge. A sale above that
 * which is not a named switch stops the import instead of being guessed at. The limit is
 * required: a profile with `internalCash` says the account pays nothing out, so every sale that
 * is not in a switch must be a charge, and there is no default size for one.
 *
 * Values are in the account's currency. A trade in another currency is never part of a switch,
 * and a sale in another currency cannot be compared with the limit, so it stops the import.
 *
 * Pure: no database, network, or logging. Used by the Snowball importer (`snowball.ts`) and the
 * Aviva trade-confirmation importer (`aviva-contract-note.ts`).
 */
export type SwitchTrade = {
  /** YYYY-MM-DD, as the source dates the trade. */
  date: string;
  /** The fund as the source identifies it (ISIN or symbol). */
  fund: string;
  side: "BUY" | "SELL";
  /** The trade's cash value, to the penny, in the account's currency. */
  value: string;
};

export type InternalCashOptions = {
  /** Fund switches. In each, the sales must equal the purchases to the penny. */
  switches?: Array<{ note: string; trades: SwitchTrade[] }>;
  /** Every sale that is not part of a switch pays a charge, and may be no larger than this. */
  chargeSalesUpTo: string;
};

const MONEY = /^\d+\.\d\d$/;
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** True for a YYYY-MM-DD text that names a day the calendar has (not 2025-02-30). */
export function isRealDay(text: string): boolean {
  const match = DAY.exec(text);
  if (!match) return false;
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

/** A profile's YYYY-MM-DD day: the shape and a day the calendar has. */
export const zDay = z.string().refine(isRealDay, { message: "is not a real YYYY-MM-DD date" });

/** The profile's `internalCash` entry, for the import scripts. */
export const internalCashSchema = z
  .object({
    switches: z
      .array(
        z
          .object({
            note: z.string().min(1),
            trades: z
              .array(
                z
                  .object({
                    date: zDay,
                    fund: z.string().min(1),
                    side: z.enum(["BUY", "SELL"]),
                    value: z.string().regex(MONEY)
                  })
                  .strict()
              )
              .min(2)
          })
          .strict()
      )
      .optional(),
    chargeSalesUpTo: z.string().regex(MONEY)
  })
  .strict();

export type CashLeg =
  /** Money from or to outside: a deposit before the buy, a withdrawal after the sell. */
  | { kind: "EXTERNAL" }
  /** One leg of a named switch: no cash row. */
  | { kind: "SWITCH"; note: string }
  /** A sale that pays a charge: a fee after the sell. */
  | { kind: "CHARGE" };

export type InternalCashTrade = { date: string; fund: string; side: "BUY" | "SELL"; value: Decimal; currency: string };

export type InternalCash = {
  legFor(trade: InternalCashTrade): CashLeg;
  /** Switch trades the profile names that no trade asked for. */
  unused(): SwitchTrade[];
  /**
   * Switches some of whose trades were asked for and some not: each with the named trades that
   * were not. A switch half written would leave the plan holding cash it never had, or short of it.
   */
  incomplete(): Array<{ note: string; missing: SwitchTrade[] }>;
};

/**
 * The cash legs under `options`, or the plain rule (every trade external) when there are none.
 * `currency` is the account's: switch values and the charge limit are in it.
 */
export function createInternalCash(options: InternalCashOptions | undefined, context: { currency: string }): InternalCash {
  if (!options) {
    return { legFor: () => ({ kind: "EXTERNAL" }), unused: () => [], incomplete: () => [] };
  }
  if (typeof options.chargeSalesUpTo !== "string") {
    throw new Error(
      "internalCash needs chargeSalesUpTo: the account pays nothing out, so every sale outside a named switch pays a charge, and the profile must say how large one can be"
    );
  }
  const limit = MONEY.test(options.chargeSalesUpTo) ? new Decimal(options.chargeSalesUpTo) : null;
  if (!limit || !limit.gt(0)) {
    throw new Error(`chargeSalesUpTo "${options.chargeSalesUpTo}" is not a positive amount in pounds and pence`);
  }
  const pending: Array<{ trade: SwitchTrade; note: string; group: number; used: boolean }> = [];
  (options.switches ?? []).forEach((entry, group) => {
    let sold = new Decimal(0);
    let bought = new Decimal(0);
    for (const trade of entry.trades) {
      if (!MONEY.test(trade.value) || !new Decimal(trade.value).gt(0)) {
        throw new Error(`Switch "${entry.note}": value "${trade.value}" is not a positive amount in pounds and pence`);
      }
      if (!isRealDay(trade.date)) throw new Error(`Switch "${entry.note}": date "${trade.date}" is not a real YYYY-MM-DD date`);
      if (trade.side === "SELL") sold = sold.plus(trade.value);
      else bought = bought.plus(trade.value);
      pending.push({ trade, note: entry.note, group, used: false });
    }
    if (sold.isZero() || !sold.eq(bought)) {
      throw new Error(`Switch "${entry.note}": its sales (${sold.toFixed(2)}) and purchases (${bought.toFixed(2)}) must be equal and not zero`);
    }
  });

  return {
    legFor(trade) {
      if (!trade.value.gt(0)) throw new Error(`${trade.date}: the ${trade.side === "BUY" ? "purchase" : "sale"} of ${trade.fund} has a cash value of ${trade.value.toFixed()}, not a positive amount`);
      if (trade.currency !== context.currency) {
        if (trade.side === "BUY") return { kind: "EXTERNAL" };
        throw new Error(
          `${trade.date}: the sale of ${trade.fund} is in ${trade.currency}, and the profile's switches and chargeSalesUpTo are in the account's ${context.currency}; ` +
            "a sale in another currency cannot be placed in a switch or compared with the charge limit"
        );
      }
      const named = pending.find(
        (entry) => !entry.used && entry.trade.date === trade.date && entry.trade.fund === trade.fund && entry.trade.side === trade.side && trade.value.eq(entry.trade.value)
      );
      if (named) {
        named.used = true;
        return { kind: "SWITCH", note: named.note };
      }
      if (trade.side === "BUY") return { kind: "EXTERNAL" };
      if (trade.value.gt(limit)) {
        throw new Error(
          `${trade.date}: the sale of ${trade.fund} for ${trade.value.toFixed(2)} is above the largest charge sale the profile allows ` +
            `(${limit.toFixed(2)}) and is not in a switch it names. Add the switch to the profile, or raise chargeSalesUpTo`
        );
      }
      return { kind: "CHARGE" };
    },
    unused() {
      return pending.filter((entry) => !entry.used).map((entry) => entry.trade);
    },
    incomplete() {
      const result: Array<{ note: string; missing: SwitchTrade[] }> = [];
      const groups = new Set(pending.map((entry) => entry.group));
      for (const group of groups) {
        const entries = pending.filter((entry) => entry.group === group);
        const missing = entries.filter((entry) => !entry.used);
        if (missing.length && missing.length < entries.length) result.push({ note: entries[0].note, missing: missing.map((entry) => entry.trade) });
      }
      return result;
    }
  };
}
