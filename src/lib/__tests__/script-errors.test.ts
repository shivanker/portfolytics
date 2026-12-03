import { describe, expect, it } from "vitest";
import { operatorErrorText, UsageError } from "@/lib/script-errors";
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
