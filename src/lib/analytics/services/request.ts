/**
 * Request-scoped reads shared by every service call of one server render: the stored
 * valuation snapshot and the user's ledger. React's `cache` keeps a value for one server
 * request only (outside a React server render it does not cache at all), so a page that calls
 * two services decodes the snapshot once, and nothing survives the request.
 */
import { cache } from "react";
import type { PrismaClient } from "@prisma/client";
import { loadAccounts, loadClassificationOverrides, loadTransactions } from "@/lib/ledger/loader";
import { openSnapshot } from "@/lib/valuation/snapshot-store";
import type { VaultContext } from "@/lib/vault/context";

export const requestSnapshot = cache((prisma: PrismaClient, vault: VaultContext, buildId: string) => openSnapshot(prisma, vault, buildId));
export const requestTransactions = cache((prisma: PrismaClient, vault: VaultContext) => loadTransactions(prisma, vault));
export const requestAccounts = cache((prisma: PrismaClient, vault: VaultContext) => loadAccounts(prisma, vault));
export const requestClassifications = cache((prisma: PrismaClient, vault: VaultContext) => loadClassificationOverrides(prisma, vault));

/**
 * The memo map for one user's service calls in one server request (`memo.ts`), so the
 * sections and services of one page share loaded data. Outside a React server render each
 * call gets its own map.
 */
export const requestMemo = cache((userId: string): Map<string, Promise<unknown>> => {
  void userId;
  return new Map();
});
