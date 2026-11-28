/**
 * Review finding 12: links name an instrument by the user's instrument token, never by its
 * catalogue id. Each exported link builder is given a row whose token differs from its id, and
 * the source of every page and component is scanned for a link built from an instrument id.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { memberHref } from "@/components/analytics/diversification/MemberTable";
import { holdingDetailHref } from "@/components/analytics/holdings/register";
import { holdingHref } from "@/components/analytics/performance/ReturnSources";
import { classificationUrl } from "@/components/analytics/diversification/classification-api";
import { transactionsHref } from "@/lib/ledger/transaction-filter";

const ID = "cm3x9k2p40000catalogueid1";
const TOKEN = "UsersOwnTokenAbcdef_12";

describe("instrument links", () => {
  it("every builder puts the token in the URL and never the catalogue id", () => {
    const hrefs = [
      memberHref({ instrumentToken: TOKEN, accountIds: ["acc-1"] }, "account", "period=1Y"),
      holdingDetailHref({ instrumentToken: TOKEN, accountId: "acc-1" }, ""),
      holdingHref(TOKEN, ""),
      classificationUrl(TOKEN),
      transactionsHref(TOKEN, "acc-1")
    ];
    for (const href of hrefs) {
      expect(href).toContain(TOKEN);
      expect(href).not.toContain(ID);
    }
    expect(memberHref({ instrumentToken: null, accountIds: ["acc-1"] }, "account", "")).toBeNull();
  });

  it("no page or component builds a URL from an instrument id", () => {
    const offenders: string[] = [];
    const visit = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== "__tests__") visit(full);
        } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
          const source = fs.readFileSync(full, "utf8");
          const patterns = [
            /\/holdings\/\$\{[^}]*instrumentId/,
            /\/classifications\/\$\{[^}]*instrumentId/,
            /\/market-data\/links\/\$\{/,
            /[?&]instrumentId=/,
            /URLSearchParams\(\{\s*instrumentId/,
            /mirror\("edit",\s*[^)]*instrumentId/
          ];
          for (const pattern of patterns) if (pattern.test(source)) offenders.push(`${path.relative(process.cwd(), full)}: ${pattern}`);
        }
      }
    };
    visit(path.join(process.cwd(), "src/components"));
    visit(path.join(process.cwd(), "src/app"));
    visit(path.join(process.cwd(), "src/lib/ledger"));
    expect(offenders).toEqual([]);
  });
});
