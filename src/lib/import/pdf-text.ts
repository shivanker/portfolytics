import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { MAX_INFLATED_BYTES } from "@/lib/import/limits";

/** The largest statement PDF read; a yearly statement is a few hundred kilobytes. */
export const MAX_STATEMENT_PDF_BYTES = 32 * 1024 * 1024;
/** The largest text a statement file may give, whether a `.txt` file or `pdftotext`'s output. */
export const MAX_STATEMENT_TEXT_BYTES = MAX_INFLATED_BYTES;
/** How long `pdftotext` may run on one file before it is stopped. */
export const PDF_TEXT_TIMEOUT_MS = 60_000;

export type ReadStatementTextOptions = {
  /** The `pdftotext` to run (default: the one on the path). */
  tool?: string;
  /** How long one run may take, in milliseconds (default `PDF_TEXT_TIMEOUT_MS`). */
  timeoutMs?: number;
};

/**
 * The file's bytes, read once from one descriptor: the path is opened once (without waiting on a
 * FIFO or a device), the descriptor must be a regular file, and at most `limit` + 1 bytes are read
 * from it, so a file that grows, or is replaced, after it was opened is refused without reading
 * more than that.
 */
function readBounded(filePath: string, limit: number, what: string): Buffer {
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error(`${what} is not a regular file`);
    if (stat.size > limit) throw new Error(`${what} is ${stat.size} bytes; the most read is ${limit}`);
    // Sized for the file as it is now; a file still growing is read on, a chunk at a time, only
    // until it passes the limit.
    const chunk = Buffer.alloc(Math.min(limit + 1, Math.max(stat.size + 1, 64 * 1024)));
    const chunks: Buffer[] = [];
    let length = 0;
    while (length <= limit) {
      const read = fs.readSync(fd, chunk, 0, Math.min(chunk.length, limit + 1 - length), null);
      if (read === 0) break;
      chunks.push(Buffer.from(chunk.subarray(0, read)));
      length += read;
    }
    if (length > limit) throw new Error(`${what} grew past ${limit} bytes while it was read; the most read is ${limit}`);
    return Buffer.concat(chunks, length);
  } finally {
    fs.closeSync(fd);
  }
}

/** Why a run of the tool failed, in words that never include the statement's text. */
function failure(tool: string, result: ReturnType<typeof spawnSync>, timeoutMs: number): string | null {
  const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT") return `${tool} is not installed; install poppler-utils to read PDF statements`;
  if (code === "ETIMEDOUT" || (result.signal && result.error)) return `${tool} did not finish within ${timeoutMs} ms`;
  if (code === "ENOBUFS") return `${tool} wrote more than ${MAX_STATEMENT_TEXT_BYTES} bytes of text`;
  // A tool that stops early closes its input before it is all written (EPIPE); its exit says why.
  if (result.error && !(code === "EPIPE" && result.status !== null)) return `${tool} could not be run (${code ?? "unknown error"})`;
  if (result.signal) return `${tool} was stopped by ${result.signal}`;
  if (result.status !== 0) {
    const first = String(result.stderr ?? "").trim().split("\n")[0] ?? "";
    return `${tool} exited with status ${result.status}${first ? `: ${first.slice(0, 200)}` : ""}`;
  }
  if (code === "EPIPE") return `${tool} finished without reading the whole file`;
  return null;
}

/**
 * The text of a statement file. A PDF is read with poppler's `pdftotext -layout`, which
 * keeps table rows on one line; a `.txt` file is taken to be that output already.
 *
 * The file is read once. Those bytes are hashed for the record and handed to `pdftotext` on
 * its standard input, so the text always comes from the bytes the hash names, and the file's
 * name never reaches the tool's arguments (a name beginning with a dash cannot be read as an
 * option). The run is bounded in time and in output.
 *
 * `pdftotext` must be installed on the host that runs the import (Debian: poppler-utils).
 * Only command-line loaders use this; the app never does, and its hosting has no `pdftotext`.
 */
export function readStatementText(
  filePath: string,
  options: ReadStatementTextOptions = {}
): { text: string; extraction: Record<string, string> } {
  if (!/\.pdf$/i.test(filePath)) {
    const text = readBounded(filePath, MAX_STATEMENT_TEXT_BYTES, "the text file").toString("utf8");
    return { text, extraction: { tool: "none (text file)" } };
  }
  const tool = options.tool ?? "pdftotext";
  const timeout = options.timeoutMs ?? PDF_TEXT_TIMEOUT_MS;
  const bytes = readBounded(filePath, MAX_STATEMENT_PDF_BYTES, "the PDF");

  // `pdftotext -v` prints its version to standard error.
  const probe = spawnSync(tool, ["-v"], { encoding: "utf8", timeout, stdio: ["ignore", "pipe", "pipe"] });
  const probeFailure = failure(tool, probe, timeout);
  if (probeFailure) throw new Error(probeFailure);
  const version = `${probe.stderr ?? ""}\n${probe.stdout ?? ""}`.trim().split("\n")[0]?.trim() || "unknown";

  const run = spawnSync(tool, ["-layout", "-", "-"], {
    input: bytes,
    timeout,
    killSignal: "SIGKILL",
    maxBuffer: MAX_STATEMENT_TEXT_BYTES,
    stdio: ["pipe", "pipe", "pipe"]
  });
  const runFailure = failure(tool, run, timeout);
  if (runFailure) throw new Error(runFailure);
  return {
    text: run.stdout.toString("utf8"),
    extraction: {
      tool: "pdftotext -layout",
      version,
      pdfSha256: createHash("sha256").update(bytes).digest("hex")
    }
  };
}
