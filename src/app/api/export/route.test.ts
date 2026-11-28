import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  vault: { userId: "user-1" },
  requireApiVault: vi.fn(),
  streamUserExport: vi.fn(),
  logError: vi.fn()
}));

vi.mock("@/lib/security/auth", () => ({ requireApiVault: mocks.requireApiVault }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/export/user-export", () => ({ streamUserExport: mocks.streamUserExport }));
vi.mock("@/lib/log", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/log")>();
  return { ...actual, log: { ...actual.log, error: mocks.logError } };
});

import { GET } from "@/app/api/export/route";

const request = (headers: Record<string, string>) => new Request("http://localhost/api/export", { headers });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireApiVault.mockResolvedValue(mocks.vault);
  mocks.streamUserExport.mockImplementation(async function* () {
    yield '{\n  "synthetic": ';
    yield "true\n}";
  });
});

describe("GET /api/export", () => {
  it("answers a same-origin request with the attachment", async () => {
    const response = await GET(request({ "sec-fetch-site": "same-origin" }));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(response.headers.get("content-length")).toBeNull(); // streamed, never buffered whole
    expect(await response.text()).toBe('{\n  "synthetic": true\n}');
    expect(mocks.streamUserExport).toHaveBeenCalledWith(expect.anything(), mocks.vault);
  });

  it("checks the session before the response starts", async () => {
    mocks.requireApiVault.mockRejectedValue(Object.assign(new Error("Unauthorized"), { status: 401 }));
    const response = await GET(request({ "sec-fetch-site": "same-origin" }));
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.streamUserExport).not.toHaveBeenCalled();
  });

  it("breaks the stream off on a failure mid-way and logs only the error's safe form", async () => {
    mocks.streamUserExport.mockImplementation(async function* () {
      yield "{";
      throw new Error("synthetic-canary-amount 123.45");
    });
    const response = await GET(request({ "sec-fetch-site": "same-origin" }));
    expect(response.status).toBe(200);
    await expect(response.text()).rejects.toThrow();
    expect(mocks.logError).toHaveBeenCalledTimes(1);
    const [event, fields] = mocks.logError.mock.calls[0];
    expect(event).toBe("export.stream_failed");
    expect(JSON.stringify(fields)).not.toContain("synthetic-canary-amount");
  });

  // Review finding 11: a link or redirect on another site must not make a signed-in browser
  // save the decrypted portfolio. The cookie is SameSite=Lax, so it travels on a top-level
  // cross-site navigation; the browser's Sec-Fetch-Site header says where it came from.
  it.each([["cross-site"], ["same-site"], ["none"], [undefined]])("refuses Sec-Fetch-Site %s before reading anything", async (site) => {
    const response = await GET(request(site === undefined ? {} : { "sec-fetch-site": site }));
    expect(response.status).toBe(403);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("content-disposition")).toBeNull();
    expect(mocks.requireApiVault).not.toHaveBeenCalled();
    expect(mocks.streamUserExport).not.toHaveBeenCalled();
  });
});
