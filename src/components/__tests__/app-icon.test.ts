import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { colors } from "@/lib/ui/tokens";

describe("app icon", () => {
  it("is the brand mark in the brand colours, served by the App Router icon convention", () => {
    const svg = readFileSync(fileURLToPath(new URL("../../app/icon.svg", import.meta.url)), "utf8");
    expect(svg).toMatch(/^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" viewBox="0 0 32 32"/);
    expect(svg).toContain(`fill="${colors["brand-bed"]}"`);
    expect(svg).toContain(`stroke="${colors["brand-mark"]}"`);
    expect(svg.match(/<path d="M\d+ 24V14l6-6"\/>/g)).toHaveLength(3);
  });
});
