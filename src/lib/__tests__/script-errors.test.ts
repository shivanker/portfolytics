import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { LoaderCommitRefused } from "@/lib/import/loader-commit";
import { operatorErrorText, readInput, readProfile, ScriptRefusal, UsageError } from "@/lib/script-errors";
import { ScriptUnlockError } from "@/lib/vault/context";

describe("operatorErrorText", () => {
  it("prints the fixed message of an expected failure", () => {
    expect(operatorErrorText(new UsageError("--id is required"))).toBe("--id is required");
    expect(operatorErrorText(Object.assign(new Error("A row of this pair is already an end of another recorded transfer"), { status: 409 }))).toBe(
      "A row of this pair is already an end of another recorded transfer"
    );
    expect(operatorErrorText(new ScriptUnlockError("Wrong password"))).toBe("Wrong password");
  });

  it("never prints the message of an unexpected error, which could carry a value", () => {
    const text = operatorErrorText(new Error("Invalid value 1234.56 for account Synthetic-ISA"));
    expect(text).not.toContain("1234.56");
    expect(text).not.toContain("Synthetic-ISA");
    expect(text).toMatch(/^Failed unexpectedly: Error/);
    // A server error status is not a refusal written for the operator.
    expect(operatorErrorText(Object.assign(new Error("secret 99.10"), { status: 500 }))).not.toContain("99.10");
    expect(operatorErrorText("plain 42.00")).not.toContain("42.00");
  });
});

describe("the command-line loaders' failures", () => {
  it("print a script's own refusal and a loader's refusal, which are written for the operator", () => {
    expect(operatorErrorText(new ScriptRefusal("Refusing to go further while there are problems"))).toBe("Refusing to go further while there are problems");
    const refused = new LoaderCommitRefused(["row 1 is CONFLICT (amount) at commit"], { staged: true });
    expect(operatorErrorText(refused)).toBe(refused.message);
    expect(refused.message).toContain("row 1 is CONFLICT (amount) at commit");
  });

  it("turn what a reader of the operator's own input throws into a refusal, and leave a usage mistake as it is", () => {
    expect(() => readInput("The exports", () => { throw new Error('Line 3: Date "13/40/2020" is not understood'); })).toThrow(
      new ScriptRefusal('The exports: Line 3: Date "13/40/2020" is not understood')
    );
    expect(() => readInput("The exports", () => { throw new UsageError("--file is required"); })).toThrow(new UsageError("--file is required"));
    expect(readInput("The exports", () => 42)).toBe(42);
  });

  it("name each field of a profile that does not pass its schema", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "profile-"));
    try {
      const file = path.join(dir, "profile.json");
      const schema = z.object({ planNumber: z.string().min(1), funds: z.record(z.string(), z.object({ name: z.string() })) }).strict();
      fs.writeFileSync(file, JSON.stringify({ planNumber: "", funds: { GB00TEST0001: {} } }));
      let error: unknown;
      try {
        readProfile(schema, file);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(UsageError);
      expect((error as Error).message).toMatch(/^The profile .*profile\.json is not valid:\n  - planNumber: .+\n  - funds\.GB00TEST0001\.name: .+$/);
      fs.writeFileSync(file, "{ not json");
      expect(() => readProfile(schema, file)).toThrow(new UsageError(`The profile ${file} is not JSON`));
      expect(() => readProfile(schema, path.join(dir, "missing.json"))).toThrow(UsageError);
      fs.writeFileSync(file, JSON.stringify({ planNumber: "AB1", funds: {} }));
      expect(readProfile(schema, file)).toEqual({ planNumber: "AB1", funds: {} });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("are printed through operatorErrorText by every importing script, never as a raw message", () => {
    const scripts = [
      "import-statement",
      "import-schwab",
      "import-hargreaves",
      "import-snowball",
      "import-corrections",
      "import-aviva-statements",
      "import-aviva-contract-notes"
    ];
    for (const name of scripts) {
      const source = fs.readFileSync(path.join(process.cwd(), "scripts", `${name}.ts`), "utf8");
      expect(source, name).toContain("console.error(operatorErrorText(error))");
      expect(source, name).not.toMatch(/error instanceof Error \? error\.message/);
      expect(source, name).not.toMatch(/throw new Error\(/);
    }
  });
});
