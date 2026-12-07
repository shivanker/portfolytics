import { TransactionType } from "@prisma/client";
import { D, Decimal } from "@/lib/decimal";
import { settledCash, type SettledCash } from "@/lib/ledger/settlement";
import { affectsCash, affectsQuantity } from "@/lib/ledger/transaction-semantics";

/**
 * Inputs to the ledger stepper, in the shape Prisma returns a transaction with its account
 * (and institution) and instrument included. `id`, `tradeDate`, `price`, `fees`, and `taxes`
 * are carried for callers such as the valuation engine; holdings semantics ignore them.
 */
export type LedgerTransactionInput = {
  id?: string;
  tradeDate?: Date;
  accountId: string;
  instrumentId: string | null;
  type: TransactionType;
  currency: string;
  quantity: Decimal.Value | null;
  price?: Decimal.Value | null;
  amount: Decimal.Value;
  /** Breakdown of `amount`, already inside it; never applied to cash or cost again. */
  fees?: Decimal.Value | null;
  taxes?: Decimal.Value | null;
  fxRate: Decimal.Value | null;
  account: {
    name: string;
    currency: string | null;
    institution: { name: string; slug: string };
  };
  instrument: {
    id: string;
    name: string;
    symbol: string | null;
    currency: string | null;
  } | null;
};

export type PositionKey = string; // `${accountId}:${instrumentId}`

export type PositionState = {
  accountId: string;
  instrumentId: string;
  accountName: string;
  institutionName: string;
  instrumentName: string;
  symbol: string | null;
  /** The instrument's trading currency (falls back to the first transaction's currency). */
  currency: string | null;
  quantity: Decimal;
  /** In `costCurrency`, the currency purchases were paid in; see `LedgerHolding`. */
  bookCost: Decimal;
  averageCost: Decimal;
  /** Null when purchases of one position were paid in different currencies. */
  costCurrency: string | null;
};

export type CashState = { accountId: string; accountName: string; currency: string; balance: Decimal };

export type LedgerEffect = {
  /** settledCash(tx, account): the cash the row moved, in the currency it settled in. */
  settled: SettledCash;
  /** affectsCash(tx.type): whether `settled` was applied to the account's cash. */
  cashApplied: boolean;
  /** null when the row has no instrument or does not change quantity. */
  position: null | {
    key: PositionKey;
    kind: "ACQUIRE" | "DISPOSE" | "SPLIT" | "ADJUST";
    quantityBefore: Decimal;
    quantityAfter: Decimal;
    /** |quantity| removed from a long holding by a disposal, clamped to that holding; zero for
     *  every other kind, and for a disposal that adds to a short position. */
    reduction: Decimal;
    /** Quantity of a short position an acquisition closed (zero when nothing was short). That
     *  part of the row's cash closes the short and is not cost of a holding. */
    covered: Decimal;
    bookCostBefore: Decimal;
    bookCostAfter: Decimal;
  };
};

const ACQUISITIONS = new Set<TransactionType>([TransactionType.BUY, TransactionType.VEST, TransactionType.TRANSFER_IN]);
const DISPOSALS = new Set<TransactionType>([TransactionType.SELL, TransactionType.TRANSFER_OUT]);

export function positionKey(accountId: string, instrumentId: string | null): PositionKey {
  return `${accountId}:${instrumentId}`;
}

/**
 * Applies ledger transactions one at a time and keeps the resulting positions and cash.
 * This is the single implementation of holdings semantics: `computeLedgerHoldings()` and
 * the valuation engine both drive it.
 *
 * `amount` is the net cash movement (fees and taxes are inside it), and each cash leg is
 * counted in the currency the broker settled it in; see `settledCash()`. Feed transactions in
 * ledger order (`compareLedgerOrder` in `day-order.ts`: the instant, the rank within a day, then
 * the import identity).
 */
export class LedgerStepper {
  private readonly positionStates = new Map<PositionKey, PositionState>();
  private readonly cashStates = new Map<string, CashState>();
  private readonly costCurrencySeen = new Set<PositionKey>();

  apply(tx: LedgerTransactionInput): LedgerEffect {
    const settled = settledCash(tx, {
      currency: tx.account.currency,
      institutionSlug: tx.account.institution.slug
    });

    const cashApplied = affectsCash(tx.type);
    if (cashApplied) {
      const cashKey = `${tx.accountId}:${settled.currency}`;
      const existing =
        this.cashStates.get(cashKey) ??
        ({
          accountId: tx.accountId,
          accountName: tx.account.name,
          currency: settled.currency,
          balance: new Decimal(0)
        } satisfies CashState);
      existing.balance = existing.balance.plus(settled.amount);
      this.cashStates.set(cashKey, existing);
    }

    if (!tx.instrument || !affectsQuantity(tx.type)) {
      return { settled, cashApplied, position: null };
    }

    const key = positionKey(tx.accountId, tx.instrumentId);
    const existing =
      this.positionStates.get(key) ??
      ({
        accountId: tx.accountId,
        instrumentId: tx.instrument.id,
        accountName: tx.account.name,
        institutionName: tx.account.institution.name,
        instrumentName: tx.instrument.name,
        symbol: tx.instrument.symbol,
        currency: tx.instrument.currency ?? tx.currency,
        quantity: new Decimal(0),
        bookCost: new Decimal(0),
        averageCost: new Decimal(0),
        costCurrency: null
      } satisfies PositionState);

    const quantityBefore = existing.quantity;
    const bookCostBefore = existing.bookCost;
    const quantity = D(tx.quantity ?? 0);
    let kind: "ACQUIRE" | "DISPOSE" | "SPLIT" | "ADJUST";
    let reduction = new Decimal(0);
    let covered = new Decimal(0);

    if (ACQUISITIONS.has(tx.type)) {
      kind = "ACQUIRE";
      // Buying while short first closes the short; only the part that opens a long holding is
      // its cost, in proportion to the quantity (a short position carries no cost).
      if (quantity.gt(0) && quantityBefore.lt(0)) covered = Decimal.min(quantity, quantityBefore.neg());
      const cost = covered.isZero() ? settled.amount.abs() : settled.amount.abs().times(quantity.minus(covered)).div(quantity);
      existing.quantity = existing.quantity.plus(quantity);
      existing.bookCost = existing.bookCost.plus(cost);
      if (!cost.isZero()) {
        if (!this.costCurrencySeen.has(key)) {
          this.costCurrencySeen.add(key);
          existing.costCurrency = settled.currency;
        } else if (existing.costCurrency !== settled.currency) {
          existing.costCurrency = null;
        }
      }
    } else if (DISPOSALS.has(tx.type)) {
      kind = "DISPOSE";
      reduction = quantityBefore.gt(0) ? Decimal.min(quantity.abs(), quantityBefore) : new Decimal(0);
      const costReduction = existing.averageCost.mul(reduction);
      existing.quantity = existing.quantity.minus(quantity.abs());
      existing.bookCost = Decimal.max(new Decimal(0), existing.bookCost.minus(costReduction));
    } else {
      // affectsQuantity() leaves only SPLIT and ADJUSTMENT here.
      kind = tx.type === TransactionType.SPLIT ? "SPLIT" : "ADJUST";
      existing.quantity = existing.quantity.plus(quantity);
    }

    // A position that is closed or short holds nothing at cost, so no cost carries into a later holding.
    if (existing.quantity.lte(0)) existing.bookCost = new Decimal(0);
    existing.averageCost = existing.quantity.isZero()
      ? new Decimal(0)
      : existing.bookCost.div(existing.quantity);
    this.positionStates.set(key, existing);

    return {
      settled,
      cashApplied,
      position: {
        key,
        kind,
        quantityBefore,
        quantityAfter: existing.quantity,
        reduction,
        covered,
        bookCostBefore,
        bookCostAfter: existing.bookCost
      }
    };
  }

  position(key: PositionKey): Readonly<PositionState> | undefined {
    return this.positionStates.get(key);
  }

  /** Every position seen so far, including closed ones, in first-seen order. */
  positions(): IterableIterator<Readonly<PositionState>> {
    return this.positionStates.values();
  }

  /** Every account × currency cash balance seen so far, including zero ones. */
  cashBalances(): IterableIterator<Readonly<CashState>> {
    return this.cashStates.values();
  }
}
