import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";

/**
 * The text of a statement file. A PDF is read with poppler's `pdftotext -layout`, which
 * keeps table rows on one line; a `.txt` file is taken to be that output already.
 *
 * `pdftotext` must be installed on the host that runs the import (Debian: poppler-utils).
 * Only command-line loaders use this; the app never does, and its hosting has no `pdftotext`.
 */
export function readStatementText(filePath: string): { text: string; extraction: Record<string, string> } {
  if (!/\.pdf$/i.test(filePath)) return { text: fs.readFileSync(filePath, "utf8"), extraction: { tool: "none (text file)" } };
  let version: string;
  try {
    // `pdftotext -v` prints its version to stderr and exits 0.
    version = execFileSync("pdftotext", ["-v"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (error) {
    const stderr = (error as { stderr?: string }).stderr;
    if (!stderr) throw new Error("pdftotext is not installed; install poppler-utils to read PDF statements");
    version = stderr.trim();
  }
  const text = execFileSync("pdftotext", ["-layout", filePath, "-"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return {
    text,
    extraction: {
      tool: "pdftotext -layout",
      version: version.split("\n")[0] || "unknown",
      pdfSha256: createHash("sha256").update(fs.readFileSync(filePath)).digest("hex")
    }
  };
}
