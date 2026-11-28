import { describe, expect, it } from "vitest";
import { GENERAL_SLOTS, MAX_WAITERS, RESERVED_SLOTS, ScryptBusyError, scryptGateState, TRUSTED_MAX_WAITERS, withScryptSlot } from "@/lib/security/scrypt-gate";

function blocker() {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  return { gate, open };
}

describe("scrypt gate (review finding 5)", () => {
  it("allows two general derivations at once and refuses a third after a short wait", async () => {
    const hold = blocker();
    const running = Array.from({ length: GENERAL_SLOTS }, () => withScryptSlot("general", () => hold.gate));
    expect(scryptGateState().inUse).toBe(GENERAL_SLOTS);
    const started = Date.now();
    await expect(withScryptSlot("general", async () => "ran")).rejects.toBeInstanceOf(ScryptBusyError);
    expect(Date.now() - started).toBeLessThan(1000);
    hold.open();
    await Promise.all(running);
    expect(scryptGateState()).toEqual({ inUse: 0, waiting: 0 });
  });

  it("keeps one slot for callers who proved something, which a general flood cannot take", async () => {
    const hold = blocker();
    const flood = Array.from({ length: GENERAL_SLOTS }, () => withScryptSlot("general", () => hold.gate));
    const refused = withScryptSlot("general", async () => "ran");
    await expect(withScryptSlot("trusted", async () => "owner", "account-owner")).resolves.toBe("owner");
    await expect(refused).rejects.toBeInstanceOf(ScryptBusyError);
    const trusted = Array.from({ length: RESERVED_SLOTS }, (_, i) => withScryptSlot("trusted", () => hold.gate, `account-${i}`));
    await expect(withScryptSlot("trusted", async () => "x", "account-other")).rejects.toBeInstanceOf(ScryptBusyError);
    hold.open();
    await Promise.all([...flood, ...trusted]);
  });

  it("hands a freed slot to a waiter, and refuses at once when too many wait", async () => {
    const hold = blocker();
    const running = Array.from({ length: GENERAL_SLOTS }, () => withScryptSlot("general", () => hold.gate));
    const waiting = Array.from({ length: MAX_WAITERS }, () => withScryptSlot("general", async () => "late").catch((e: unknown) => e));
    await expect(withScryptSlot("general", async () => "x")).rejects.toBeInstanceOf(ScryptBusyError);
    hold.open();
    await Promise.all(running);
    const outcomes = await Promise.all(waiting);
    expect(outcomes.filter((o) => o === "late").length).toBeGreaterThan(0);
    expect(scryptGateState()).toEqual({ inUse: 0, waiting: 0 });
  });

  // Review 2, finding 9: one account holder signing in to their own account in a loop took all
  // three slots and locked every other password operation out.
  it("lets one account hold at most one trusted slot, so the others stay free", async () => {
    const hold = blocker();
    const first = withScryptSlot("trusted", () => hold.gate, "looping-account");
    expect(scryptGateState().inUse).toBe(1);
    // The same account's next derivation waits for the first instead of taking another slot.
    const second = withScryptSlot("trusted", async () => "second", "looping-account");
    expect(scryptGateState()).toEqual({ inUse: 1, waiting: 1 });
    // A third from that account is refused at once; it never fills the trusted list.
    await expect(withScryptSlot("trusted", async () => "third", "looping-account")).rejects.toBeInstanceOf(ScryptBusyError);
    // Everyone else still gets the free slots.
    await expect(withScryptSlot("general", async () => "other user")).resolves.toBe("other user");
    await expect(withScryptSlot("trusted", async () => "another owner", "another-account")).resolves.toBe("another owner");
    hold.open();
    await first;
    await expect(second).resolves.toBe("second");
    expect(scryptGateState()).toEqual({ inUse: 0, waiting: 0 });
  });

  it("gives trusted callers their own waiting list, which a general flood cannot fill", async () => {
    const hold = blocker();
    const running = [
      ...Array.from({ length: GENERAL_SLOTS }, () => withScryptSlot("general", () => hold.gate)),
      withScryptSlot("trusted", () => hold.gate, "busy-owner")
    ];
    const flood = Array.from({ length: MAX_WAITERS }, () => withScryptSlot("general", async () => "late").catch((e: unknown) => e));
    await expect(withScryptSlot("general", async () => "x")).rejects.toBeInstanceOf(ScryptBusyError);
    // Two trusted callers at once still wait instead of being refused.
    const owners = Array.from({ length: Math.min(2, TRUSTED_MAX_WAITERS) }, (_, i) => withScryptSlot("trusted", async () => `owner-${i}`, `owner-${i}`));
    expect(scryptGateState().waiting).toBe(MAX_WAITERS + owners.length);
    hold.open();
    await Promise.all(running);
    expect(await Promise.all(owners.map((p) => p.catch((e: unknown) => e)))).toEqual(owners.map((_, i) => `owner-${i}`));
    await Promise.all(flood);
    expect(scryptGateState()).toEqual({ inUse: 0, waiting: 0 });
  });

  it("refuses a trusted derivation that names no account", async () => {
    await expect(withScryptSlot("trusted", async () => "x")).rejects.toThrow("A trusted derivation names its account");
  });

  it("releases the slot when the work throws", async () => {
    await expect(withScryptSlot("general", async () => { throw new Error("synthetic"); })).rejects.toThrow("synthetic");
    expect(scryptGateState()).toEqual({ inUse: 0, waiting: 0 });
  });
});
