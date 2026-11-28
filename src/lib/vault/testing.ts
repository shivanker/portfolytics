/**
 * Test support: a vault context with real, freshly generated keys and no database row, for
 * unit tests of the repositories and of code that takes a context. Integration tests that
 * need a stored user with unlockable keys use `tests/integration/helpers/vault-user.ts`.
 *
 * Imported only from tests; nothing in `src/` outside tests may use it.
 */
import { deriveVaultKeys, generateDataKey } from "@/lib/vault/crypto";
import { VaultContext } from "@/lib/vault/context";
import type { UserRole } from "@prisma/client";

export function testVault(userId = "test-user-00000000", role: UserRole = "USER"): VaultContext {
  const dataKey = generateDataKey();
  const keys = deriveVaultKeys(dataKey);
  dataKey.fill(0);
  return new VaultContext({ userId, role, keys, debug: false });
}
