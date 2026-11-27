import { TransactionType } from "@prisma/client";

const externalFlows = new Set<TransactionType>([
  TransactionType.DEPOSIT,
  TransactionType.WITHDRAWAL,
  TransactionType.TRANSFER_IN,
  TransactionType.TRANSFER_OUT
]);

const quantityAffecting = new Set<TransactionType>([
  TransactionType.BUY,
  TransactionType.SELL,
  TransactionType.TRANSFER_IN,
  TransactionType.TRANSFER_OUT,
  TransactionType.SPLIT,
  TransactionType.VEST,
  TransactionType.ADJUSTMENT
]);

const cashAffecting = new Set<TransactionType>([
  TransactionType.BUY,
  TransactionType.SELL,
  TransactionType.DEPOSIT,
  TransactionType.WITHDRAWAL,
  TransactionType.TRANSFER_IN,
  TransactionType.TRANSFER_OUT,
  TransactionType.DIVIDEND,
  TransactionType.INTEREST,
  TransactionType.FEE,
  TransactionType.TAX,
  TransactionType.FX,
  TransactionType.VEST,
  TransactionType.ADJUSTMENT
]);

export function isExternalFlow(type: TransactionType): boolean {
  return externalFlows.has(type);
}

export function affectsQuantity(type: TransactionType): boolean {
  return quantityAffecting.has(type);
}

export function affectsCash(type: TransactionType): boolean {
  return cashAffecting.has(type);
}

export function signedQuantityDirection(type: TransactionType): 1 | -1 | 0 {
  if (new Set<TransactionType>([TransactionType.BUY, TransactionType.TRANSFER_IN, TransactionType.VEST]).has(type)) return 1;
  if (new Set<TransactionType>([TransactionType.SELL, TransactionType.TRANSFER_OUT]).has(type)) return -1;
  if (type === TransactionType.SPLIT || type === TransactionType.ADJUSTMENT) return 1;
  return 0;
}
