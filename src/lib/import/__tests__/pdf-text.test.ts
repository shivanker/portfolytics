import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MAX_STATEMENT_TEXT_BYTES, readStatementText } from "@/lib/import/pdf-text";

/** A one-page PDF that shows `line`, with a correct cross-reference table. */
function syntheticPdf(line: string): Buffer {
  const stream = `BT /F1 12 Tf 72 720 Td (${line}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(body.length);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

const hasPdftotext = !spawnSync("pdftotext", ["-v"]).error;

let dir: string;
beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-text-"));
});
afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** A stand-in for `pdftotext` that records its arguments and the bytes it was given. */
function fakeTool(script: string): string {
  const file = path.join(dir, `fake-${Math.random().toString(36).slice(2)}.sh`);
  fs.writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  return file;
}

describe("readStatementText", () => {
  it.skipIf(!hasPdftotext)("reads a PDF whose name begins with a dash, and records the tool's version", () => {
    const file = path.join(dir, "-layout.pdf");
    fs.writeFileSync(file, syntheticPdf("Synthetic statement line 12.34"));
    const { text, extraction } = readStatementText(file);
    expect(text).toContain("Synthetic statement line 12.34");
    expect(extraction.tool).toBe("pdftotext -layout");
    expect(extraction.version).toMatch(/pdftotext version \d/);
    expect(extraction.pdfSha256).toBe(createHash("sha256").update(fs.readFileSync(file)).digest("hex"));
  });

  it("gives the tool the file's bytes on standard input, never its name, and hashes those same bytes", () => {
    const pdf = syntheticPdf("bytes");
    const file = path.join(dir, "-opw.pdf");
    fs.writeFileSync(file, pdf);
    const argsFile = path.join(dir, "args.txt");
    const inputFile = path.join(dir, "input.bin");
    const tool = fakeTool(
      `if [ "$1" = "-v" ]; then echo "pdftotext version 0.0.1" >&2; exit 0; fi\n` +
        `printf '%s\\n' "$@" > "${argsFile}"\ncat > "${inputFile}"\necho "text out"`
    );
    const openSpy = vi.spyOn(fs, "openSync");
    const readSpy = vi.spyOn(fs, "readFileSync");
    const { text, extraction } = readStatementText(file, { tool });
    const opens = openSpy.mock.calls.filter(([target]) => target === file).length;
    const pathReads = readSpy.mock.calls.filter(([target]) => target === file).length;
    openSpy.mockRestore();
    readSpy.mockRestore();
    expect(opens).toBe(1);
    expect(pathReads).toBe(0);
    expect(fs.readFileSync(argsFile, "utf8").trim().split("\n")).toEqual(["-layout", "-", "-"]);
    expect(fs.readFileSync(inputFile).equals(pdf)).toBe(true);
    expect(text.trim()).toBe("text out");
    expect(extraction.version).toBe("pdftotext version 0.0.1");
    expect(extraction.pdfSha256).toBe(createHash("sha256").update(pdf).digest("hex"));
  });

  it("stops a run that does not finish in time", () => {
    const file = path.join(dir, "slow.pdf");
    fs.writeFileSync(file, syntheticPdf("slow"));
    const tool = fakeTool(`if [ "$1" = "-v" ]; then echo "pdftotext version 0.0.1" >&2; exit 0; fi\nexec sleep 5`);
    const started = Date.now();
    expect(() => readStatementText(file, { tool, timeoutMs: 300 })).toThrow(/did not finish within 300 ms/);
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it("refuses a run that fails rather than returning its partial text", () => {
    const file = path.join(dir, "broken.pdf");
    fs.writeFileSync(file, syntheticPdf("broken"));
    const tool = fakeTool(`if [ "$1" = "-v" ]; then echo "pdftotext version 0.0.1" >&2; exit 0; fi\necho partial\necho "Syntax Error: broken" >&2\nexit 1`);
    expect(() => readStatementText(file, { tool })).toThrow(/exited with status 1: Syntax Error: broken/);
  });

  it("says when the tool is not installed", () => {
    const file = path.join(dir, "missing.pdf");
    fs.writeFileSync(file, syntheticPdf("missing"));
    expect(() => readStatementText(file, { tool: path.join(dir, "no-such-tool") })).toThrow(/is not installed/);
  });

  it("reads a text file once and refuses one larger than a statement's text can be", () => {
    const small = path.join(dir, "-statement.txt");
    fs.writeFileSync(small, "Synthetic text\n");
    expect(readStatementText(small)).toEqual({ text: "Synthetic text\n", extraction: { tool: "none (text file)" } });

    const large = path.join(dir, "large.txt");
    fs.writeFileSync(large, "");
    fs.truncateSync(large, MAX_STATEMENT_TEXT_BYTES + 1);
    expect(() => readStatementText(large)).toThrow(/the most read is/);
    fs.rmSync(large);
  });

  it("refuses a path that is not a regular file before reading or running anything", () => {
    for (const name of ["folder.txt", "folder.pdf"]) {
      const folder = path.join(dir, name);
      fs.mkdirSync(folder);
      expect(() => readStatementText(folder, { tool: path.join(dir, "no-such-tool") })).toThrow(/is not a regular file$/);
    }
  });

  it.skipIf(spawnSync("mkfifo", ["--version"]).error !== undefined)("refuses a named pipe at once instead of waiting for a writer", () => {
    const pipe = path.join(dir, "pipe.txt");
    expect(spawnSync("mkfifo", [pipe]).status).toBe(0);
    expect(() => readStatementText(pipe)).toThrow("the text file is not a regular file");
  });

  it("reads no more than one byte past the limit from a file larger than its size said when it was opened", () => {
    const large = path.join(dir, "growing.txt");
    fs.writeFileSync(large, "");
    fs.truncateSync(large, MAX_STATEMENT_TEXT_BYTES + 4096);
    // As if the file grew after it was opened: the descriptor's size is still the small one.
    const real = fs.fstatSync;
    const statSpy = vi.spyOn(fs, "fstatSync").mockImplementation(((fd: number) => Object.assign(real(fd), { size: 10 })) as typeof fs.fstatSync);
    const readSpy = vi.spyOn(fs, "readSync");
    try {
      expect(() => readStatementText(large)).toThrow(/grew past \d+ bytes while it was read/);
      // readSync(fd, buffer, offset, length, position): the fourth argument is the length asked for.
      const requested = readSpy.mock.calls.reduce((total, call) => total + Number((call as unknown[])[3]), 0);
      expect(requested).toBeLessThanOrEqual(MAX_STATEMENT_TEXT_BYTES + 1);
    } finally {
      statSpy.mockRestore();
      readSpy.mockRestore();
      fs.rmSync(large);
    }
  });
});
