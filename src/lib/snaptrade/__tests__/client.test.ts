import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildSignedQuery,
  canonicalJson,
  isSnapTradeAuthError,
  generateConnectionPortalUrl,
  SnapTradeRequestError,
  snapTradeSignature
} from "@/lib/snaptrade/client";

afterEach(() => vi.unstubAllGlobals());

describe("SnapTrade error diagnostics", () => {
  const credentials = { clientId: "private-client", consumerKey: "private-secret%value" };

  it("preserves the provider reason and reference while redacting credentials and portal URLs", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
      code: "1012",
      detail: `Invalid redirect for ${credentials.clientId}: ${credentials.consumerKey}; encoded=${encodeURIComponent(credentials.consumerKey)}; user-secret. https://connect.snaptrade.com/redeem?token=sensitive-token`
    }), { status: 400, headers: { "x-request-id": "request-123" } })));
    const error = await generateConnectionPortalUrl({
      credentials, auth: { mode: "COMMERCIAL", userId: "provider-user", userSecret: "user-secret" }
    }).catch(error => error);
    expect(error).toBeInstanceOf(SnapTradeRequestError);
    expect(error).toMatchObject({ upstreamStatus: 400, requestId: "request-123", upstreamCode: "1012" });
    expect(error.detail).toContain("Invalid redirect");
    for (const secret of [credentials.clientId, credentials.consumerKey, encodeURIComponent(credentials.consumerKey), "user-secret", "sensitive-token"]) {
      expect(JSON.stringify(error)).not.toContain(secret);
      expect(error.message).not.toContain(secret);
    }
  });

  it("does not expose HTML error bodies or malformed diagnostic references", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response('<html>private upstream page</html>', {
      status: 403, headers: { "x-request-id": "https://private.example/token" }
    })));
    await expect(generateConnectionPortalUrl({ credentials, auth: { mode: "PERSONAL" } })).rejects.toMatchObject({
      upstreamStatus: 403, requestId: null, upstreamCode: null, detail: null
    });
  });
});

describe("canonicalJson", () => {
  it("sorts object keys recursively while preserving arrays", () => {
    expect(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: 3 } })).toBe(
      '{"a":{"c":3,"d":[2,{"y":2,"z":1}]},"b":1}'
    );
  });
});

describe("snapTradeSignature", () => {
  it("matches SDK key encoding for spaces, percent signs, Unicode, and reserved URI characters", () => {
    // SDK requestAfterHook uses encodeURI, not encodeURIComponent. The pinned
    // digest uses Web Crypto with key bytes: key%20%25%20%C3%A9/?#+=
    expect(
      snapTradeSignature({
        consumerKey: "key % é/?#+=",
        path: "/snapTrade/login",
        query: "clientId=demo-client&timestamp=1725000000",
        body: { connectionType: "read" }
      })
    ).toBe("4dUqxq+DCd4eWQ154Kr4mhbEiS50LmHRn1fISDoIbbU=");
  });

  it("signs the canonical root path for bodyless requests with content null", () => {
    expect(
      snapTradeSignature({
        consumerKey: "consumer-key-123",
        path: "/accounts",
        query: "clientId=demo-client&timestamp=1725000000&userId=finalytics_u1&userSecret=sec"
      })
    ).toBe("KLNF1+HzmNjVFEP8Xv7lTDh37YmK0+9fOZTpa0ZzBlQ=");
  });

  it("signs request bodies as content", () => {
    expect(
      snapTradeSignature({
        consumerKey: "consumer-key-123",
        path: "/snapTrade/registerUser",
        query: "clientId=demo-client&timestamp=1725000000",
        body: { userId: "finalytics_u1" }
      })
    ).toBe("V84bJWXcqRF+jX9Ys9mwCvjpAIM0R5WX4GYtyu/nzuw=");
  });

  it("treats empty object bodies as content null", () => {
    const withEmptyBody = snapTradeSignature({
      consumerKey: "k",
      path: "/x",
      query: "q",
      body: {}
    });
    const withoutBody = snapTradeSignature({ consumerKey: "k", path: "/x", query: "q" });
    expect(withEmptyBody).toBe(withoutBody);
  });
});

describe("isSnapTradeAuthError", () => {
  it("recognizes upstream 401/403 as auth failures", () => {
    expect(isSnapTradeAuthError(Object.assign(new Error("x"), { upstreamStatus: 401 }))).toBe(true);
    expect(isSnapTradeAuthError(Object.assign(new Error("x"), { upstreamStatus: 403 }))).toBe(true);
  });

  it("treats other failures as non-auth", () => {
    expect(isSnapTradeAuthError(Object.assign(new Error("x"), { upstreamStatus: 503 }))).toBe(false);
    expect(isSnapTradeAuthError(new Error("network down"))).toBe(false);
    expect(isSnapTradeAuthError(null)).toBe(false);
  });
});

describe("buildSignedQuery", () => {
  it("sorts parameters so the signed string is canonical regardless of call order", () => {
    expect(
      buildSignedQuery({
        userId: "finalytics_u1",
        userSecret: "sec",
        startDate: "2026-08-22",
        offset: "0",
        limit: "1000",
        clientId: "demo-client",
        timestamp: "1725000000"
      })
    ).toBe(
      "clientId=demo-client&limit=1000&offset=0&startDate=2026-08-22&timestamp=1725000000&userId=finalytics_u1&userSecret=sec"
    );
  });

  it("drops undefined values and leaves the verified control-plane order unchanged", () => {
    expect(
      buildSignedQuery({
        clientId: "demo-client",
        timestamp: "1725000000",
        userId: "finalytics_u1",
        userSecret: "sec",
        broker: undefined
      })
    ).toBe("clientId=demo-client&timestamp=1725000000&userId=finalytics_u1&userSecret=sec");
  });
});
