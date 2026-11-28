import { createGzip, gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { readCsv } from "@/lib/import/formats/values";
import { assertLineLimit, countLineBreaks, formFromBody, inflateUpload, MAX_COMPRESSED_BYTES, MAX_FILE_LINES, MAX_INFLATED_BYTES, MAX_STATEMENT_ROWS, MAX_UPLOAD_BODY_BYTES, readBoundedBody, UploadError } from "@/lib/import/upload";

/** Gzips `total` bytes of zeros chunk by chunk, so the test never holds the inflated size. */
async function zeroBomb(total: number): Promise<Uint8Array> {
  const gzip = createGzip({ level: 9 });
  const out: Buffer[] = [];
  gzip.on("data", (chunk: Buffer) => out.push(chunk));
  const done = new Promise<void>((resolve) => gzip.on("end", () => resolve()));
  const chunk = Buffer.alloc(1024 * 1024);
  for (let written = 0; written < total; written += chunk.length) {
    if (!gzip.write(chunk)) await new Promise<void>((resolve) => gzip.once("drain", () => resolve()));
  }
  gzip.end();
  await done;
  return new Uint8Array(Buffer.concat(out));
}

function refusal(run: () => unknown): UploadError {
  try {
    run();
  } catch (error) {
    if (error instanceof UploadError) return error;
    throw error;
  }
  throw new Error("expected a refusal");
}

describe("inflating an upload", () => {
  it("returns the file's text exactly, a byte-order mark included", () => {
    const text = "﻿Date,Action,Amount\n2025-01-02,Deposit,100\n";
    expect(inflateUpload(gzipSync(Buffer.from(text, "utf8")))).toBe(text);
  });

  it("keeps the limits under the platform's 4.5 MB request body", () => {
    expect(MAX_UPLOAD_BODY_BYTES).toBeLessThan(4_500_000);
    expect(MAX_COMPRESSED_BYTES).toBe(4 * 1024 * 1024);
    expect(MAX_INFLATED_BYTES).toBe(16 * 1024 * 1024);
  });

  it("refuses a file the form did not compress", () => {
    const error = refusal(() => inflateUpload(new Uint8Array(Buffer.from("Date,Action,Amount\n"))));
    expect(error.status).toBe(415);
  });

  it("refuses a compressed file above the compressed limit before inflating it", () => {
    const error = refusal(() => inflateUpload(new Uint8Array([0x1f, 0x8b, 0, 0, 0, 0]), { compressed: 4 }));
    expect(error.status).toBe(413);
  });

  it("refuses a damaged compressed file", () => {
    const gz = gzipSync(Buffer.from("Date,Action,Amount\n".repeat(50)));
    expect(refusal(() => inflateUpload(gz.subarray(0, gz.length - 12))).message).toBe("The compressed file is damaged.");
  });

  it("refuses text that is not UTF-8", () => {
    expect(refusal(() => inflateUpload(gzipSync(Buffer.from([0x44, 0xff, 0xfe, 0x0a])))).status).toBe(415);
  });

  it("refuses an empty file", () => {
    expect(refusal(() => inflateUpload(gzipSync(Buffer.alloc(0)))).message).toBe("The file is empty.");
  });

  it("refuses a file that inflates past the limit, at the limit", () => {
    const text = "x".repeat(2048);
    expect(inflateUpload(gzipSync(Buffer.from(text)), { inflated: 2048 })).toBe(text);
    expect(refusal(() => inflateUpload(gzipSync(Buffer.from(`${text}y`)), { inflated: 2048 })).status).toBe(413);
  });

  it("refuses a decompression bomb without allocating its inflated size", async () => {
    const bomb = await zeroBomb(512 * 1024 * 1024);
    expect(bomb.length).toBeLessThan(MAX_COMPRESSED_BYTES);
    const before = process.memoryUsage();
    const started = Date.now();
    const error = refusal(() => inflateUpload(bomb));
    const after = process.memoryUsage();
    expect(error.status).toBe(413);
    expect(error.message).toBe("The file is larger than 16 MB. Export a shorter period and upload each file separately.");
    // Half a gigabyte inflated would show here; the refusal stops at the 16 MiB limit.
    expect(after.arrayBuffers + after.external - (before.arrayBuffers + before.external)).toBeLessThan(128 * 1024 * 1024);
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 30_000);
});

describe("reading a request body under a cap", () => {
  const request = (body: BodyInit, headers: Record<string, string> = {}) => new Request("http://localhost/upload", { method: "POST", body, headers, duplex: "half" } as RequestInit);

  it("reads a body within the cap", async () => {
    expect(Buffer.from(await readBoundedBody(request("hello"), 10)).toString()).toBe("hello");
  });

  it("refuses a declared length above the cap without reading", async () => {
    let pulled = false;
    const stream = new ReadableStream({ pull: () => void (pulled = true) }, { highWaterMark: 0 });
    await expect(readBoundedBody(request(stream, { "content-length": "11" }), 10)).rejects.toMatchObject({ status: 413 });
    expect(pulled).toBe(false);
  });

  it("stops reading the moment a body with no declared length passes the cap", async () => {
    let chunks = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunks += 1;
        controller.enqueue(new Uint8Array(4));
      },
      cancel() {
        cancelled = true;
      }
    });
    await expect(readBoundedBody(request(stream), 10)).rejects.toMatchObject({ status: 413 });
    expect(chunks).toBeLessThanOrEqual(4);
    expect(cancelled).toBe(true);
  });

  it("parses a multipart form from the bounded bytes, and refuses another content type", async () => {
    const form = new FormData();
    form.set("fileName", "statement.csv");
    const encoded = new Request("http://localhost/upload", { method: "POST", body: form });
    const body = await readBoundedBody(encoded);
    expect((await formFromBody(body, encoded.headers.get("content-type"))).get("fileName")).toBe("statement.csv");
    await expect(formFromBody(body, "application/json")).rejects.toMatchObject({ status: 415 });
  });
});

describe("bounding the lines of a file before it is stored or parsed (review 2, finding 1)", () => {
  it("counts every line break: LF, CRLF, and a lone CR", () => {
    expect(countLineBreaks("")).toBe(0);
    expect(countLineBreaks("a\nb\r\nc\rd")).toBe(3);
    expect(countLineBreaks("a\r\n\r\n")).toBe(2);
  });

  it("allows ten times the row limit and refuses a line more, with a 413 about size", () => {
    expect(MAX_FILE_LINES).toBe(10 * MAX_STATEMENT_ROWS);
    expect(() => assertLineLimit("x\n".repeat(MAX_FILE_LINES))).not.toThrow();
    let refusal: unknown;
    try {
      assertLineLimit("x\n".repeat(MAX_FILE_LINES + 1));
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(UploadError);
    expect(refusal).toMatchObject({ status: 413, message: "The file has more than 200,000 lines. Export a shorter period and upload each file separately." });
  });

  it("refuses 16 MiB of two-byte lines (16 KiB compressed) in well under a second, before any parser sees it", () => {
    const content = inflateUpload(gzipSync(Buffer.from("x\n".repeat(MAX_INFLATED_BYTES / 2), "utf8")));
    const started = performance.now();
    expect(() => assertLineLimit(content)).toThrow(UploadError);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("stops the CSV parser one record past the limit as a second defence", () => {
    expect(() => readCsv("h\n" + "x\n".repeat(MAX_FILE_LINES + 5))).toThrow("The file has more than 200,000 records.");
    expect(readCsv("a,b\n1,2\n\n3,4\n").rows).toEqual([
      { line: 2, cells: ["1", "2"] },
      { line: 4, cells: ["3", "4"] }
    ]);
  });
});
