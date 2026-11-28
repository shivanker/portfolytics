"use client";

import Link from "next/link";
import type { AllocationMember, AllocationSlice, Dimension } from "@/lib/analytics/types";
import { formatGbp, formatWeight, plural } from "@/lib/ui/format";
import { cssVar, type ColorToken } from "@/lib/ui/tokens";
import { TableScroller } from "@/components/analytics/shared/table";
import { ACCOUNT_LIKE_DIMENSIONS } from "@/components/analytics/diversification/dimensions";

/**
 * Holding detail for a member, addressed by the user's instrument token (never the catalogue id);
 * account-like groups name the account so detail opens on it.
 */
export function memberHref(member: Pick<AllocationMember, "instrumentToken" | "accountIds">, dimension: Dimension, linkQuery: string): string | null {
  if (!member.instrumentToken) return null;
  const params = new URLSearchParams(linkQuery);
  if (ACCOUNT_LIKE_DIMENSIONS.has(dimension) && member.accountIds.length === 1) params.set("account", member.accountIds[0]);
  const query = params.toString();
  return `/holdings/${encodeURIComponent(member.instrumentToken)}${query ? `?${query}` : ""}`;
}

function accountsText(ids: readonly string[], names: Record<string, string>): string {
  if (ids.length === 0) return "—";
  if (ids.length === 1) return names[ids[0]] ?? "1 account";
  return `${ids.length} accounts`;
}

/**
 * A bucket's constituent holdings and cash. Weights are shares of the whole portfolio, as
 * the DTO reports them: the denominator stays fixed to the portfolio, so members add up to
 * the bucket's weight, not to 100%.
 */
export function MemberTable({
  slice,
  dimension,
  linkQuery,
  accountNames,
  complete,
  label
}: {
  slice: AllocationSlice;
  dimension: Dimension;
  linkQuery: string;
  accountNames: Record<string, string>;
  complete: boolean;
  label: string;
}) {
  if (!slice.members.length) return <p className="text-sub py-2">No holdings or cash in this group at the closing date.</p>;
  return (
    <TableScroller label={label} maxHeight={320}>
      <table className="data-table has-sticky-head">
        <thead>
          <tr>
            <th scope="col">Holding</th>
            <th scope="col" className="is-left">
              Account
            </th>
            <th scope="col">Value</th>
            <th scope="col">Portfolio weight</th>
          </tr>
        </thead>
        <tbody>
          {slice.members.map((member) => {
            const href = memberHref(member, dimension, linkQuery);
            return (
              <tr key={`${member.key}|${member.accountIds.join(",")}`}>
                <th scope="row" className="!whitespace-normal">
                  {href ? (
                    <Link href={href} className="row-link">
                      {member.name}
                    </Link>
                  ) : (
                    member.name
                  )}
                  {member.symbol ? <small>{member.symbol}</small> : null}
                </th>
                <td className="is-left">{accountsText(member.accountIds, accountNames)}</td>
                <td>{formatGbp(member.value, { decimals: 2 })}</td>
                <td>{complete ? formatWeight(member.weight, 2) : <span className="text-muted">weight unknown</span>}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </TableScroller>
  );
}

/** "8 holdings and cash", "Cash only", "1 holding". */
export function memberSummary(slice: Pick<AllocationSlice, "holdings" | "members" | "isCash">): string {
  const cash = slice.members.some((m) => m.instrumentId === null);
  if (slice.holdings === 0) return cash || slice.isCash ? `Cash · ${plural(slice.members.length, "balance")}` : "No holdings";
  return `${plural(slice.holdings, "holding")}${cash ? " and cash" : ""}`;
}

/** A colour swatch, with a border in forced-colours mode (global CSS). */
export function Swatch({ color }: { color: ColorToken | null }) {
  return <i aria-hidden="true" className="swatch" style={{ background: color ? cssVar(color) : "transparent", border: color ? undefined : "1px solid var(--line)" }} />;
}
