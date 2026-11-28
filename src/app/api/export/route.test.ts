import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  vault: { userId: "user-1" },
  requireApiVault: vi.fn(),
  buildUserExport: vi.fn()
}));

vi.mock("@/lib/security/auth", () => ({ requireApiVault: mocks.requireApiVault }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/export/user-export", () => ({ buildUserExport: mocks.buildUserExport }));

import { GET } from "@/app/api/export/route";

const request = (headers: Record<string, string>) => new Request("http://localhost/api/export", { headers });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireApiVault.mockResolvedValue(mocks.vault);
  mocks.buildUserExport.mockResolvedValue({ synthetic: true });
});

describe("GET /api/export", () => {
  it("answers a same-origin request with the attachment", async () => {
    const response = await GET(request({ "sec-fetch-site": "same-origin" }));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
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
    expect(mocks.buildUserExport).not.toHaveBeenCalled();
  });
});
