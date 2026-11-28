import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLogSink } from "@/lib/log";

const mocks = vi.hoisted(() => ({ queryRaw: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: { $queryRaw: mocks.queryRaw } }));

import { GET } from "@/app/api/health/route";

const CANARY = "postgresql://synthetic-user:synthetic-secret-77@db.example.invalid/x";
let lines: string[] = [];
let restore: () => void;

beforeEach(() => {
  lines = [];
  restore = setLogSink((line) => lines.push(line));
  mocks.queryRaw.mockReset();
});
afterEach(() => restore());

describe("GET /api/health", () => {
  it("answers ok after one database round trip", async () => {
    mocks.queryRaw.mockResolvedValue([{ "?column?": 1 }]);
    const response = await GET();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ ok: true, service: "portfolytics" });
  });

  // Review finding 5: the route had no error handling, so a database failure escaped to the
  // framework with its message.
  it("answers 503 with a fixed body and a redacted log line when the database fails", async () => {
    mocks.queryRaw.mockRejectedValue(Object.assign(new Error(`Can't reach database server at ${CANARY}`), { code: "P1001" }));
    const response = await GET();
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ ok: false, service: "portfolytics" });
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({ event: "health.failed", error: { class: "Error", code: "P1001" } });
    expect(lines.join("\n") + text).not.toContain("synthetic-secret-77");
  });
});
