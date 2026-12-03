import { describe, expect, it } from "vitest";
import { AVIVA_CONTRACT_NOTE_PROVIDER, AVIVA_HISTORY_PROVIDER } from "@/lib/import/aviva-contract-note";
import { AVIVA_STATEMENT_PROVIDER } from "@/lib/import/aviva-statement";
import { CORRECTION_PROVIDER } from "@/lib/import/corrections";
import { STATEMENT_FORMATS } from "@/lib/import/formats";
import { HARGREAVES_PROVIDER } from "@/lib/import/hargreaves";
import { SCHWAB_PROVIDER } from "@/lib/import/schwab";
import { SNOWBALL_PROVIDER } from "@/lib/import/snowball";
import { LOADER_PROVIDERS } from "@/lib/ledger/ingestion";

describe("the command-line loaders' providers", () => {
  it("are exactly the list the single-batch commit refuses without a run", () => {
    const loaders = [
      SCHWAB_PROVIDER,
      HARGREAVES_PROVIDER,
      AVIVA_STATEMENT_PROVIDER,
      AVIVA_CONTRACT_NOTE_PROVIDER,
      AVIVA_HISTORY_PROVIDER,
      SNOWBALL_PROVIDER,
      CORRECTION_PROVIDER
    ];
    expect([...LOADER_PROVIDERS].sort()).toEqual([...loaders].sort());
  });

  it("are never an upload format's, so an ordinary upload still commits on its own", () => {
    for (const format of STATEMENT_FORMATS) expect(LOADER_PROVIDERS.has(format.provider)).toBe(false);
  });
});
