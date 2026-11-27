import { describe, expect, it } from "vitest";
import { holdNewSnapTradeAccounts } from "@/lib/snaptrade/account-hold";

describe("holdNewSnapTradeAccounts", () => {
  it("is off unless the switch is explicitly on", () => {
    expect(holdNewSnapTradeAccounts({})).toBe(false);
    expect(holdNewSnapTradeAccounts({ SNAPTRADE_HOLD_NEW_ACCOUNTS: "" })).toBe(false);
    expect(holdNewSnapTradeAccounts({ SNAPTRADE_HOLD_NEW_ACCOUNTS: "false" })).toBe(false);
    expect(holdNewSnapTradeAccounts({ SNAPTRADE_HOLD_NEW_ACCOUNTS: "0" })).toBe(false);
  });

  it("accepts true and 1 in any case, with stray whitespace", () => {
    expect(holdNewSnapTradeAccounts({ SNAPTRADE_HOLD_NEW_ACCOUNTS: "true" })).toBe(true);
    expect(holdNewSnapTradeAccounts({ SNAPTRADE_HOLD_NEW_ACCOUNTS: " TRUE " })).toBe(true);
    expect(holdNewSnapTradeAccounts({ SNAPTRADE_HOLD_NEW_ACCOUNTS: "1" })).toBe(true);
  });
});
