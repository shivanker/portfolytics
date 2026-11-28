import { describe, expect, it } from "vitest";
import { isAuthorizedCronRequest } from "@/lib/api/cron-auth";

const request = (authorization?: string) =>
  new Request("http://localhost/api/cron/market-data", authorization === undefined ? {} : { headers: { authorization } });

describe("cron authorisation", () => {
  const secret = "synthetic-cron-secret-0123456789";

  it("accepts exactly the bearer secret", () => {
    expect(isAuthorizedCronRequest(request(`Bearer ${secret}`), secret)).toBe(true);
  });

  it("refuses a missing, malformed, or different secret", () => {
    expect(isAuthorizedCronRequest(request(), secret)).toBe(false);
    expect(isAuthorizedCronRequest(request(secret), secret)).toBe(false);
    expect(isAuthorizedCronRequest(request(`Bearer ${secret}x`), secret)).toBe(false);
    expect(isAuthorizedCronRequest(request(`Bearer ${secret.slice(0, -1)}`), secret)).toBe(false);
    expect(isAuthorizedCronRequest(request("Bearer "), secret)).toBe(false);
  });

  it("refuses everything when no secret is configured", () => {
    expect(isAuthorizedCronRequest(request("Bearer "), undefined)).toBe(false);
    expect(isAuthorizedCronRequest(request("Bearer undefined"), undefined)).toBe(false);
    expect(isAuthorizedCronRequest(request("Bearer "), "")).toBe(false);
  });
});
