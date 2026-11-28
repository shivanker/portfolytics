import { describe, expect, it } from "vitest";
import { sweepExpiredSessions } from "@/lib/security/session-store";

describe("session sweep (the daily cron)", () => {
  it("deletes by expiry time alone and reads no row, so it needs no key and reads nothing private", async () => {
    const calls: Array<{ model: string; operation: string; args: unknown }> = [];
    const record = (model: string) =>
      new Proxy(
        {},
        {
          get: (_target, operation: string) => async (args: unknown) => {
            calls.push({ model, operation, args });
            return { count: 2 };
          }
        }
      );
    const db = new Proxy({}, { get: (_target, model: string) => record(model) }) as never;
    const now = new Date("2026-11-28T03:00:00Z");
    expect(await sweepExpiredSessions(db, now)).toBe(2);
    expect(calls).toEqual([{ model: "session", operation: "deleteMany", args: { where: { expiresAt: { lte: now } } } }]);
  });
});
