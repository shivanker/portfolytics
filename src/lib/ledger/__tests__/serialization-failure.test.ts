import { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { isSerializationFailure } from "@/lib/ledger/ingestion";

const known = (code: string, meta?: Record<string, unknown>) =>
  new Prisma.PrismaClientKnownRequestError("failed", { code, clientVersion: "test", meta });

describe("isSerializationFailure", () => {
  it("takes a typed query's write conflict", () => {
    expect(isSerializationFailure(known("P2034"))).toBe(true);
  });

  it("takes a raw statement that failed with the database's serialization code", () => {
    expect(isSerializationFailure(known("P2010", { code: "40001", message: "could not serialize access" }))).toBe(true);
  });

  it("leaves every other raw failure, known error, and plain error alone", () => {
    expect(isSerializationFailure(known("P2010", { code: "23505" }))).toBe(false);
    expect(isSerializationFailure(known("P2010"))).toBe(false);
    expect(isSerializationFailure(known("P2002"))).toBe(false);
    expect(isSerializationFailure(new Error("40001"))).toBe(false);
  });
});
