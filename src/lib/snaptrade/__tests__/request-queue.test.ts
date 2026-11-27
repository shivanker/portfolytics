import { createServer, type Socket } from "node:net";
import { describe, expect, it, vi } from "vitest";

const config = vi.hoisted(() => ({ REDIS_URL: "redis://127.0.0.1:1" }));
vi.mock("@/lib/env", () => ({ env: config }));
import { getManualSyncJobStatus } from "@/lib/snaptrade/request-queue";

describe("request queue bounds", () => {
  it("rejects a foreign connection's job before accessing Redis", async () => {
    await expect(getManualSyncJobStatus("alice", "alice-connection", "sync-bob-connection-manual-1"))
      .rejects.toMatchObject({ status: 404 });
  });

  it("fails promptly when the Redis peer accepts connections but never responds", async () => {
    const sockets = new Set<Socket>();
    const server = createServer((socket) => { sockets.add(socket); socket.on("close", () => sockets.delete(socket)); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing test port");
    config.REDIS_URL = `redis://127.0.0.1:${address.port}`;
    const started = Date.now();
    try {
      await expect(getManualSyncJobStatus("alice", "connection-1", "sync-connection-1-manual-1")).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(8000);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 10000);
});
