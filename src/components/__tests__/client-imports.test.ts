import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * A client component's imports are bundled for the browser, where the vault repositories and the
 * database client cannot load (a development page that pulls one in fails as it hydrates). This
 * follows every value import from each "use client" file through the project's own modules and
 * fails when one reaches `src/lib/vault/` or `src/lib/prisma.ts`. Type-only imports are erased and
 * do not count. A helper a client component needs from a server module belongs in a module of its
 * own with no server imports (`src/lib/ledger/transaction-links.ts` is one).
 */

const ROOT = process.cwd();
const SRC = path.join(ROOT, "src");

function resolveModule(from: string, specifier: string): string | null {
  let base: string;
  if (specifier.startsWith("@/")) base = path.join(SRC, specifier.slice(2));
  else if (specifier.startsWith(".")) base = path.resolve(path.dirname(from), specifier);
  else return null; // a package
  for (const suffix of ["", ".ts", ".tsx", "/index.ts", "/index.tsx"]) {
    const candidate = base + suffix;
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/** The modules a file imports or re-exports for their values (not `import type`, not all-`type` names). */
export function valueImports(source: string): string[] {
  const found: string[] = [];
  const statement = /^\s*(?:import|export)\s+(type\s+)?([^;]*?)\s+from\s+["']([^"']+)["']|^\s*import\s+["']([^"']+)["']/gms;
  for (const match of source.matchAll(statement)) {
    if (match[4]) {
      found.push(match[4]);
      continue;
    }
    if (match[1]) continue;
    const clause = match[2];
    const named = clause.match(/\{([^}]*)\}/);
    const onlyNamed = named !== null && clause.replace(named[0], "").replace(/[,\s]/g, "") === "";
    if (onlyNamed && named[1].split(",").map((name) => name.trim()).filter(Boolean).every((name) => name.startsWith("type "))) continue;
    found.push(match[3]);
  }
  return found;
}

function sourceFiles(dir: string, files: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "__tests__") sourceFiles(full, files);
    } else if (/\.tsx?$/.test(entry.name)) files.push(full);
  }
  return files;
}

const isServerOnly = (file: string) => file.startsWith(path.join(SRC, "lib", "vault") + path.sep) || file === path.join(SRC, "lib", "prisma.ts");

/** The import chain from `client` to the first server-only module it reaches, or null. */
function chainToServerModule(client: string): string[] | null {
  const cameFrom = new Map<string, string | null>([[client, null]]);
  const queue = [client];
  while (queue.length > 0) {
    const file = queue.shift() as string;
    for (const specifier of valueImports(readFileSync(file, "utf8"))) {
      const target = resolveModule(file, specifier);
      if (!target || cameFrom.has(target)) continue;
      cameFrom.set(target, file);
      if (isServerOnly(target)) {
        const chain: string[] = [];
        for (let at: string | null = target; at; at = cameFrom.get(at) ?? null) chain.unshift(path.relative(ROOT, at));
        return chain;
      }
      queue.push(target);
    }
  }
  return null;
}

describe("client components", () => {
  const clients = sourceFiles(SRC).filter((file) => /^\s*["']use client["']/.test(readFileSync(file, "utf8")));

  it("finds the client components", () => {
    expect(clients.length).toBeGreaterThan(30);
  });

  it("reads value imports and leaves type-only ones out", () => {
    const source = [
      'import type { A } from "./a";',
      'import { type B, type C } from "./b";',
      'import { type D, e } from "./d";',
      'import F, { type G } from "./f";',
      'export { h } from "./h";',
      'export type { I } from "./i";',
      'import "./side-effect";',
      "import {",
      "  j,",
      "  type K",
      '} from "./j";'
    ].join("\n");
    expect(valueImports(source)).toEqual(["./d", "./f", "./h", "./side-effect", "./j"]);
  });

  it("never import a vault repository or the database client, directly or through another module", () => {
    const chains = clients.map(chainToServerModule).filter((chain): chain is string[] => chain !== null);
    expect(chains.map((chain) => chain.join(" -> "))).toEqual([]);
  });
});
