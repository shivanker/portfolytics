import { describe, expect, it } from "vitest";
import { jsonError, noStoreJson } from "@/lib/api/response";

describe("API responses", () => {
  it("returns controlled client errors", async () => {
    const response = jsonError(
      Object.assign(new Error("Account not found"), { status: 404 }),
    );

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: "Account not found" });
  });

  it("does not expose unexpected server errors", async () => {
    const response = jsonError(new Error("database password leaked"));

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      error: "Something went wrong",
    });
  });

  it("normalizes invalid status values to a safe server error", async () => {
    const response = jsonError(
      Object.assign(new Error("invalid status"), { status: "not-a-number" }),
      "Request failed",
    );

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({ error: "Request failed" });
  });

  it("marks successful JSON responses as private and non-cacheable", () => {
    const response = noStoreJson({ ok: true }, { status: 201 });

    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  });
});
