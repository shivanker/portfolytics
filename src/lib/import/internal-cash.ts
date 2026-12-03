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
 * which is not a named switch stops the import instead of being guessed at.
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
  /** The trade's cash value, to the penny. */
  value: string;
};

export type InternalCashOptions = {
  /** Fund switches. In each, the sales must equal the purchases to the penny. */
  switches?: Array<{ note: string; trades: SwitchTrade[] }>;
  /** Every sale that is not part of a switch pays a charge, and may be no larger than this. */
  chargeSalesUpTo?: string;
};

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
                    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
                    fund: z.string().min(1),
                    side: z.enum(["BUY", "SELL"]),
                    value: z.string().regex(/^\d+\.\d\d$/)
                  })
                  .strict()
              )
              .min(2)
          })
          .strict()
      )
      .optional(),
    chargeSalesUpTo: z
      .string()
      .regex(/^\d+\.\d\d$/)
      .optional()
  })
  .strict();

export type CashLeg =
  /** Money from or to outside: a deposit before the buy, a withdrawal after the sell. */
  | { kind: "EXTERNAL" }
  /** One leg of a named switch: no cash row. */
  | { kind: "SWITCH"; note: string }
  /** A sale that pays a charge: a fee after the sell. */
  | { kind: "CHARGE" };

export type InternalCash = {
  legFor(trade: { date: string; fund: string; side: "BUY" | "SELL"; value: Decimal }): CashLeg;
  /** Switch trades the profile names that no trade asked for. */
  unused(): SwitchTrade[];
};

const MONEY = /^\d+\.\d\d$/;

export function createInternalCash(options: InternalCashOptions = {}): InternalCash {
  const limit = options.chargeSalesUpTo === undefined ? null : new Decimal(options.chargeSalesUpTo);
  if (limit && (!MONEY.test(options.chargeSalesUpTo as string) || !limit.gt(0))) {
    throw new Error(`chargeSalesUpTo "${options.chargeSalesUpTo}" is not a positive amount in pounds and pence`);
  }
  const pending: Array<{ trade: SwitchTrade; note: string; used: boolean }> = [];
  for (const entry of options.switches ?? []) {
    let sold = new Decimal(0);
    let bought = new Decimal(0);
    for (const trade of entry.trades) {
      if (!MONEY.test(trade.value)) throw new Error(`Switch "${entry.note}": value "${trade.value}" is not an amount in pounds and pence`);
      if (trade.side === "SELL") sold = sold.plus(trade.value);
      else bought = bought.plus(trade.value);
      pending.push({ trade, note: entry.note, used: false });
    }
    if (sold.isZero() || !sold.eq(bought)) {
      throw new Error(`Switch "${entry.note}": its sales (${sold.toFixed(2)}) and purchases (${bought.toFixed(2)}) must be equal and not zero`);
    }
  }

  return {
    legFor(trade) {
      const named = pending.find(
        (entry) => !entry.used && entry.trade.date === trade.date && entry.trade.fund === trade.fund && entry.trade.side === trade.side && trade.value.eq(entry.trade.value)
      );
      if (named) {
        named.used = true;
        return { kind: "SWITCH", note: named.note };
      }
      if (trade.side === "BUY" || !limit) return { kind: "EXTERNAL" };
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
    }
  };
}
