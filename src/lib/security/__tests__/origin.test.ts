import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import { checkOrigin } from "@/lib/security/origin";
import { config, proxy } from "@/proxy";

const SELF = "https://portfolytics.example.test";

describe("checkOrigin", () => {
  it("lets safe methods through without an Origin", () => {
    for (const method of ["GET", "HEAD", "OPTIONS", "get"]) expect(checkOrigin(method, null, [SELF])).toBe("ok");
  });

  it("requires a matching Origin on every mutating method", () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect(checkOrigin(method, SELF, [SELF])).toBe("ok");
      expect(checkOrigin(method, `${SELF}/`, [SELF])).toBe("ok");
      expect(checkOrigin(method, null, [SELF])).toBe("missing");
      expect(checkOrigin(method, "https://evil.example.test", [SELF])).toBe("mismatch");
    }
  });

  it("compares scheme, host, and port exactly", () => {
    expect(checkOrigin("POST", "http://portfolytics.example.test", [SELF])).toBe("mismatch");
    expect(checkOrigin("POST", "https://portfolytics.example.test:8443", [SELF])).toBe("mismatch");
    expect(checkOrigin("POST", "https://sub.portfolytics.example.test", [SELF])).toBe("mismatch");
    expect(checkOrigin("POST", "https://PORTFOLYTICS.example.test", [SELF])).toBe("ok");
    expect(checkOrigin("POST", "null", [SELF])).toBe("mismatch");
    expect(checkOrigin("POST", "chrome-extension://abc", [SELF])).toBe("mismatch");
  });

  it("accepts any of the allowed origins", () => {
    expect(checkOrigin("POST", "http://127.0.0.1:3151", [SELF, "http://127.0.0.1:3151"])).toBe("ok");
  });
});

describe("proxy", () => {
  it("runs on every API route", () => {
    // The matcher now also covers pages (for the Content-Security-Policy nonce); what matters
    // here is that no API path escapes it.
    const [pattern] = config.matcher;
    for (const path of ["/api/auth/login", "/api/imports/preview", "/api/imports/x/commit", "/api/export", "/api/cron/market-data"]) {
      expect(new RegExp(`^${pattern}$`).test(path), path).toBe(true);
    }
  });

  it("refuses a cross-site POST to an API route with 403", async () => {
    const response = proxy(
      new NextRequest("https://portfolytics.example.test/api/auth/login", { method: "POST", headers: { origin: "https://evil.example.test" } })
    );
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "Cross-origin request refused" });
  });

  it("refuses a POST without an Origin and passes a same-origin one", () => {
    expect(proxy(new NextRequest("https://portfolytics.example.test/api/imports/preview", { method: "POST" })).status).toBe(403);
    const ok = proxy(new NextRequest("https://portfolytics.example.test/api/imports/preview", { method: "POST", headers: { origin: SELF } }));
    expect(ok.headers.get("x-middleware-next")).toBe("1");
  });

  it("passes GET requests (the bearer-authorised cron route included)", () => {
    const ok = proxy(new NextRequest("https://portfolytics.example.test/api/cron/market-data", { method: "GET" }));
    expect(ok.headers.get("x-middleware-next")).toBe("1");
  });
});
