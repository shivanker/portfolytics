import { describe, expect, it } from "vitest";
import { asDataKey, blindIndex, deriveVaultKeys } from "@/lib/vault/crypto";
import { VaultContext } from "@/lib/vault/context";
import { transferEndIndex, transferPairIndex } from "@/lib/vault/indexes";

// Synthetic test constants. The vectors pin the index format: changing it orphans stored decisions.
const seq = (start: number, length = 32) => Buffer.from(Array.from({ length }, (_, i) => (start + i) & 0xff));
const keys = deriveVaultKeys(asDataKey(seq(0x00)));
const vault = new VaultContext({ userId: "user_test_1", role: "USER", keys: deriveVaultKeys(asDataKey(seq(0x00))), debug: false });
const out = { accountId: "acct_test_1", dedupKey: "e:synthetic-1" };
const arrived = { accountId: "acct_test_2", dedupKey: "e:synthetic-2" };

describe("transfer decision blind indexes", () => {
  it("name a row by its account id and dedupe key, and a pair by both, in their own domains", () => {
    expect(transferEndIndex(vault, out)).toBe(blindIndex(keys.indexKey, "transfer-end", '["acct_test_1","e:synthetic-1"]'));
    expect(transferPairIndex(vault, out, arrived)).toBe(
      blindIndex(keys.indexKey, "transfer-pair", '[["acct_test_1","e:synthetic-1"],["acct_test_2","e:synthetic-2"]]')
    );
    expect(transferEndIndex(vault, out)).toBe("50IxxvmwdJTZ39JZRnsFuQ");
    expect(transferPairIndex(vault, out, arrived)).toBe("yuDv6_MxsKvXVPTmEkgKnQ");
  });

  it("depend on which row left and which arrived, and never collide across the two domains", () => {
    expect(transferPairIndex(vault, arrived, out)).not.toBe(transferPairIndex(vault, out, arrived));
    expect(transferEndIndex(vault, out)).not.toBe(blindIndex(keys.indexKey, "import-identity", '["acct_test_1","e:synthetic-1"]'));
    // A dedupe key holding a separator cannot impersonate another row's name.
    expect(transferEndIndex(vault, { accountId: "a", dedupKey: 'b","c' })).not.toBe(transferEndIndex(vault, { accountId: 'a","b', dedupKey: "c" }));
  });
});
