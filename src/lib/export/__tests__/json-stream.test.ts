/**
 * The streaming JSON writer: whatever is streamed must be exactly `JSON.stringify(value, null, 2)`
 * of the same document, however it is split into pieces.
 */
import { describe, expect, it, vi } from "vitest";
import { Decimal } from "@/lib/decimal";
import { arrayText, coalesce, fragment, objectText, streamed, textByteStream, type Member } from "@/lib/export/json-stream";

async function text(pieces: AsyncIterable<string>): Promise<string> {
  let out = "";
  for await (const piece of pieces) out += piece;
  return out;
}

async function* from<T>(items: T[]): AsyncGenerator<T> {
  for (const item of items) yield item;
}

const SAMPLE = {
  format: "synthetic/v1",
  when: new Date("2024-02-03T04:05:06.007Z"),
  amount: new Decimal("-1234.000000000001"),
  empty: [],
  emptyObject: {},
  nested: { list: [1, "two", null, { three: [3] }], note: "line one\nline two \"quoted\"   tab\t" },
  absent: undefined,
  nothing: null
};

describe("fragment", () => {
  it("is JSON.stringify(value, null, 2), re-indented to its depth", () => {
    expect(fragment(SAMPLE, 0)).toBe(JSON.stringify(SAMPLE, null, 2));
    const nested = JSON.stringify({ a: { b: SAMPLE } }, null, 2);
    expect(nested).toContain(`"b": ${fragment(SAMPLE, 2)}`);
  });

  it("refuses a value with no JSON form", () => {
    expect(() => fragment(undefined, 0)).toThrow(TypeError);
  });
});

describe("streamed documents", () => {
  it("writes an object member by member exactly as JSON.stringify writes it whole", async () => {
    const members = Object.entries(SAMPLE) as Member[];
    expect(await text(objectText(members, 0))).toBe(JSON.stringify(SAMPLE, null, 2));
    expect(await text(objectText(from(members), 0))).toBe(JSON.stringify(SAMPLE, null, 2));
  });

  it("streams arrays, nested streamed objects, and empty collections in the same form", async () => {
    const rows = [{ id: 1, values: ["a", "b"] }, { id: 2, values: [] }, { id: 3, values: [{ deep: true }] }];
    const batches = [
      { id: "b1", status: "COMMITTED", rows },
      { id: "b2", status: "STAGED", rows: [] }
    ];
    const document = { head: "h", batches, tail: [], last: { done: true } };
    const members: Member[] = [
      ["head", "h"],
      [
        "batches",
        streamed((depth) =>
          arrayText(
            from(batches.map(({ rows: batchRows, ...rest }) => streamed((d) => objectText([...Object.entries(rest), ["rows", streamed((dd) => arrayText(from(batchRows), dd))]], d)))),
            depth
          )
        )
      ],
      ["tail", streamed((depth) => arrayText(from([]), depth))],
      ["last", { done: true }]
    ];
    expect(await text(objectText(members, 0))).toBe(JSON.stringify(document, null, 2));
  });

  it("computes each member only when the writer reaches it", async () => {
    const order: string[] = [];
    async function* members(): AsyncGenerator<Member> {
      order.push("first computed");
      yield ["first", 1];
      order.push("second computed");
      yield ["second", 2];
    }
    const pieces = objectText(members(), 0);
    await pieces.next();
    expect(order).toEqual(["first computed"]);
    await text(pieces);
    expect(order).toEqual(["first computed", "second computed"]);
  });

  it("joins pieces into chunks without changing the text", async () => {
    const pieces = Array.from({ length: 50 }, (_, i) => `piece-${i};`);
    const chunks: string[] = [];
    for await (const chunk of coalesce(from(pieces), 40)) chunks.push(chunk);
    expect(chunks.join("")).toBe(pieces.join(""));
    expect(chunks.slice(0, -1).every((chunk) => chunk.length >= 40)).toBe(true);
    expect(chunks.length).toBeLessThan(pieces.length);
  });
});

describe("textByteStream", () => {
  it("produces UTF-8 bytes only as the reader pulls", async () => {
    let produced = 0;
    async function* pieces() {
      for (const piece of ["{", "\"é\"", ": 1", "}"]) {
        produced += 1;
        yield piece;
      }
    }
    const stream = textByteStream(pieces(), () => undefined);
    const reader = stream.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe("{");
    expect(produced).toBeLessThanOrEqual(2);
    const rest: Uint8Array[] = [];
    for (let next = await reader.read(); !next.done; next = await reader.read()) rest.push(next.value);
    expect(new TextDecoder().decode(Buffer.concat(rest))).toBe("\"é\": 1}");
  });

  it("reports a failure to its handler and breaks the stream with a fixed message", async () => {
    const onError = vi.fn();
    async function* pieces() {
      yield "{";
      throw new Error("canary-secret-value");
    }
    const failure = await new Response(textByteStream(pieces(), onError)).text().then(
      () => null,
      (error: unknown) => error
    );
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0][0] as Error).message).toBe("canary-secret-value");
    expect(String(failure)).not.toContain("canary-secret-value");
  });

  it("stops the producer when the reader cancels", async () => {
    let closed = false;
    async function* pieces() {
      try {
        for (;;) yield "x";
      } finally {
        closed = true;
      }
    }
    const reader = textByteStream(pieces(), () => undefined).getReader();
    await reader.read();
    await reader.cancel();
    expect(closed).toBe(true);
  });
});
