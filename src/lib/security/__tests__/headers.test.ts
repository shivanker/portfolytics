import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";
import type { NextConfig } from "next";
import { API_CONTENT_SECURITY_POLICY, newCspNonce, pageContentSecurityPolicy, STATIC_SECURITY_HEADERS } from "@/lib/security/headers";
import { config, proxy } from "@/proxy";

const ORIGIN = "http://localhost";

function directives(policy: string): Map<string, string[]> {
  return new Map(policy.split(";").map((part) => part.trim().split(/\s+/)).map(([name, ...values]) => [name, values]));
}

describe("security headers (review finding 11)", () => {
  it("a page gets a nonce policy, fresh per request, also passed to Next.js on the request", () => {
    const first = proxy(new NextRequest(`${ORIGIN}/holdings`));
    const second = proxy(new NextRequest(`${ORIGIN}/holdings`));
    const policy = first.headers.get("content-security-policy")!;
    const parsed = directives(policy);
    const nonce = /'nonce-([^']+)'/.exec(policy)?.[1];
    expect(nonce).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(second.headers.get("content-security-policy")).not.toBe(policy);
    // Next.js reads the nonce from the request's CSP header, forwarded by NextResponse.next.
    expect(first.headers.get("x-middleware-request-content-security-policy")).toBe(policy);
    expect(parsed.get("script-src")).toEqual(["'self'", `'nonce-${nonce}'`, "'strict-dynamic'"]);
    expect(parsed.get("frame-ancestors")).toEqual(["'none'"]);
    expect(parsed.get("object-src")).toEqual(["'none'"]);
    expect(parsed.get("base-uri")).toEqual(["'none'"]);
    expect(parsed.get("connect-src")).toEqual(["'self'"]);
    expect(policy).not.toContain("unsafe-eval");
    expect(parsed.get("script-src")).not.toContain("'unsafe-inline'");
  });

  it("development adds only eval and the hot-reload socket", () => {
    const nonce = newCspNonce();
    const parsed = directives(pageContentSecurityPolicy(nonce, true));
    expect(parsed.get("script-src")).toContain("'unsafe-eval'");
    expect(parsed.get("connect-src")).toEqual(["'self'", "ws:", "wss:"]);
    expect(() => pageContentSecurityPolicy("not a nonce'; script-src *")).toThrow();
  });

  it("an API response gets a policy that loads nothing, and the origin refusal keeps it", () => {
    const ok = proxy(new NextRequest(`${ORIGIN}/api/holdings`));
    expect(ok.headers.get("content-security-policy")).toBe(API_CONTENT_SECURITY_POLICY);
    expect(ok.headers.get("x-middleware-request-content-security-policy")).toBeNull();
    const refused = proxy(new NextRequest(`${ORIGIN}/api/imports/preview`, { method: "POST", headers: { origin: "https://elsewhere.example.invalid" } }));
    expect(refused.status).toBe(403);
    expect(refused.headers.get("content-security-policy")).toBe(API_CONTENT_SECURITY_POLICY);
    expect(directives(API_CONTENT_SECURITY_POLICY).get("default-src")).toEqual(["'none'"]);
  });

  it("the proxy runs on pages and API routes, not on the build's static files", () => {
    const [pattern] = config.matcher;
    const matches = (path: string) => new RegExp(`^${pattern}$`).test(path);
    for (const path of ["/", "/holdings", "/holdings/abc", "/login", "/api/export", "/api/auth/login"]) expect(matches(path), path).toBe(true);
    for (const path of ["/_next/static/chunks/app.js", "/_next/image", "/icon.svg", "/apple-icon.png", "/icons/icon-192.png", "/manifest.webmanifest"]) expect(matches(path), path).toBe(false);
  });

  it("every response carries nosniff, a same-origin referrer policy, and no framing", async () => {
    const configPath = `${process.cwd()}/next.config.mjs`;
    const { default: nextConfig } = (await import(/* @vite-ignore */ configPath)) as { default: NextConfig };
    const rules = await nextConfig.headers!();
    expect(rules).toEqual([{ source: "/:path*", headers: [...STATIC_SECURITY_HEADERS] }]);
    expect(Object.fromEntries(STATIC_SECURITY_HEADERS.map((h) => [h.key, h.value]))).toEqual({
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "same-origin",
      "X-Frame-Options": "DENY",
      // Review 2, finding 11.
      "Strict-Transport-Security": "max-age=63072000; includeSubDomains",
      "Cross-Origin-Opener-Policy": "same-origin",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=(), browsing-topics=()"
    });
    // No server action exists, so no body limit is configured for one (review 2, finding 11).
    expect(nextConfig.experimental?.serverActions).toBeUndefined();
  });
});
