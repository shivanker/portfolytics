/**
 * Upload limits and decoding for statement files (docs/ARCHITECTURE.md "Statement Upload").
 *
 * The browser gzips a file with the built-in `CompressionStream` before sending it, because
 * the hosting platform refuses request bodies above 4.5 MB. The server then enforces, in
 * order and before anything is parsed or stored:
 *
 * 1. the request body: at most `MAX_UPLOAD_BODY_BYTES`, read with a running count so a body
 *    that lies about (or omits) its length is cut off as soon as it passes the limit;
 * 2. the compressed file: at most `MAX_COMPRESSED_BYTES`, and it must be gzip;
 * 3. the inflated file: at most `MAX_INFLATED_BYTES`. Inflation runs with zlib's
 *    `maxOutputLength`, so a decompression bomb stops at the limit instead of allocating its
 *    full size;
 * 4. the text: strict UTF-8 (a byte-order mark is kept, so the stored text is the file);
 * 5. the lines: at most `MAX_FILE_LINES` (`assertLineLimit`), checked by the upload flow before it
 *    stores or parses anything.
 *
 * Errors carry an HTTP status and a message about sizes and formats only: never a file name,
 * a byte of content, or a parsed value.
 */
import { gunzipSync } from "node:zlib";

import { MAX_COMPRESSED_BYTES, MAX_FILE_LINES, MAX_INFLATED_BYTES, MAX_UPLOAD_BODY_BYTES } from "./limits";

export { MAX_COMPRESSED_BYTES, MAX_FILE_LINES, MAX_FORM_OVERHEAD_BYTES, MAX_INFLATED_BYTES, MAX_STAGED_IMPORTS, MAX_STATEMENT_ROWS, MAX_STORED_UPLOAD_BYTES, MAX_UPLOAD_BODY_BYTES } from "./limits";

const MIB = 1024 * 1024;

export class UploadError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "UploadError";
    this.status = status;
  }
}

function tooLarge(what: string, limit: number): UploadError {
  return new UploadError(`The ${what} is larger than ${limit / MIB} MB. Export a shorter period and upload each file separately.`, 413);
}

/**
 * Reads a request body with a hard cap. A declared `Content-Length` above the cap is refused
 * without reading; otherwise bytes are counted as they arrive and reading stops (and the stream
 * is cancelled) the moment the count passes the cap.
 */
export async function readBoundedBody(request: Request, limit = MAX_UPLOAD_BODY_BYTES): Promise<Uint8Array> {
  const declared = request.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared) && Number(declared) > limit) throw tooLarge("upload", MAX_COMPRESSED_BYTES);
  if (!request.body) throw new UploadError("The upload is empty.");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge("upload", MAX_COMPRESSED_BYTES);
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

/** Parses a multipart form from a body already read under the cap. */
export async function formFromBody(body: Uint8Array, contentType: string | null): Promise<FormData> {
  if (!contentType || !contentType.toLowerCase().startsWith("multipart/form-data")) {
    throw new UploadError("The upload must be sent as a form.", 415);
  }
  try {
    return await new Response(body as BodyInit, { headers: { "content-type": contentType } }).formData();
  } catch {
    throw new UploadError("The upload form could not be read.");
  }
}

/**
 * Inflates a gzipped file and decodes it as UTF-8, enforcing both size limits. The returned
 * text is the file exactly (a byte-order mark included); this is what the vault stores.
 */
export function inflateUpload(compressed: Uint8Array, limits: { compressed?: number; inflated?: number } = {}): string {
  const compressedLimit = limits.compressed ?? MAX_COMPRESSED_BYTES;
  const inflatedLimit = limits.inflated ?? MAX_INFLATED_BYTES;
  if (compressed.byteLength === 0) throw new UploadError("The file is empty.");
  if (compressed.byteLength > compressedLimit) throw tooLarge("compressed file", compressedLimit);
  if (compressed[0] !== 0x1f || compressed[1] !== 0x8b) {
    throw new UploadError("The file was not compressed by the upload form. Reload the page and try again.", 415);
  }
  let inflated: Buffer;
  try {
    inflated = gunzipSync(compressed, { maxOutputLength: inflatedLimit });
  } catch (error) {
    const code = (error as { code?: unknown })?.code;
    if (code === "ERR_BUFFER_TOO_LARGE" || error instanceof RangeError) throw tooLarge("file", inflatedLimit);
    throw new UploadError("The compressed file is damaged.");
  }
  if (inflated.byteLength === 0) throw new UploadError("The file is empty.");
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(inflated);
  } catch {
    throw new UploadError("The file is not text (UTF-8). Upload the CSV file the broker exported.", 415);
  }
}

/** Line breaks in a text: LF, CRLF (one break), and a lone CR, which CSV parsers also accept. */
export function countLineBreaks(text: string): number {
  let count = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 10) count += 1;
    else if (code === 13) {
      count += 1;
      if (text.charCodeAt(index + 1) === 10) index += 1;
    }
  }
  return count;
}

/**
 * Refuses (413) a file with more than `MAX_FILE_LINES` lines. One pass over the text, no
 * allocation, so it runs before the file is stored or parsed (review 2, finding 1).
 */
export function assertLineLimit(text: string, limit = MAX_FILE_LINES): void {
  if (countLineBreaks(text) > limit) {
    throw new UploadError(`The file has more than ${limit.toLocaleString("en-GB")} lines. Export a shorter period and upload each file separately.`, 413);
  }
}
