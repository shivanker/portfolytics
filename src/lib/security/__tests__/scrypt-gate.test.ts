import { describe, expect, it } from "vitest";
import { GENERAL_SLOTS, MAX_WAITERS, RESERVED_SLOTS, ScryptBusyError, scryptGateState, withScryptSlot } from "@/lib/security/scrypt-gate";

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
    await expect(withScryptSlot("trusted", async () => "owner")).resolves.toBe("owner");
    await expect(refused).rejects.toBeInstanceOf(ScryptBusyError);
    const trusted = Array.from({ length: RESERVED_SLOTS }, () => withScryptSlot("trusted", () => hold.gate));
    await expect(withScryptSlot("trusted", async () => "x")).rejects.toBeInstanceOf(ScryptBusyError);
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

  it("releases the slot when the work throws", async () => {
    await expect(withScryptSlot("general", async () => { throw new Error("synthetic"); })).rejects.toThrow("synthetic");
    expect(scryptGateState()).toEqual({ inUse: 0, waiting: 0 });
  });
});
