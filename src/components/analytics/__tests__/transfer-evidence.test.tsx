// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { TransferNotice } from "@/components/analytics/shared/TransferNotice";
import { evidenceSummary, transfersItem } from "@/components/analytics/shared/evidence";
import { demoTrust } from "@/lib/analytics/fixtures/demo";
import type { TrustSummary } from "@/lib/analytics/types";
import { ownTransfersNote, transfersToReviewText } from "@/lib/ui/format";

afterEach(() => cleanup());

const withTransfers = (toReview: number, notApplied: number): TrustSummary => ({ ...demoTrust, transfers: { toReview, notApplied } });

describe("transfers between the user's accounts in the evidence", () => {
  it("names the pairs waiting for review, then links that no longer apply, and nothing otherwise", () => {
    expect(transfersItem(demoTrust)).toBeNull();
    expect(transfersItem(withTransfers(0, 0))).toBeNull();
    expect(transfersItem(withTransfers(1, 0))).toMatchObject({ key: "transfers", text: "1 possible transfer between your accounts to review", tone: "warn" });
    expect(transfersItem(withTransfers(3, 2))?.text).toBe("3 possible transfers between your accounts to review");
    expect(transfersItem(withTransfers(0, 2))?.text).toBe("2 recorded transfers not applied");
    expect(evidenceSummary(withTransfers(2, 0)).at(-1)?.key).toBe("transfers");
    expect(evidenceSummary(demoTrust).some((item) => item.key === "transfers")).toBe(false);
  });

  it("explains the amount moved and words the notice", () => {
    expect(ownTransfersNote("0.00", "GBP")).toBe("");
    expect(ownTransfersNote(undefined, "GBP")).toBe("");
    expect(ownTransfersNote("1250.00", "GBP")).toMatch(/^ £1,250\.00 moved between these accounts is not counted as a deposit or a withdrawal\.$/);
    // In the user's base currency, and positive by the decimal itself.
    expect(ownTransfersNote("1250.00", "USD")).toMatch(/^ US\$1,250\.00 moved between/);
    expect(ownTransfersNote("1250.00", "EUR")).toMatch(/^ €1,250\.00 moved between/);
    expect(ownTransfersNote("0.000000000001", "GBP")).toMatch(/^ £0\.00 moved between/);
    expect(ownTransfersNote("-5.00", "GBP")).toBe("");
    expect(transfersToReviewText(2)).toBe("2 possible transfers between your accounts to review");
  });

  it("links the notice to the Reconciliation section, with no count in the address", () => {
    render(<TransferNotice count={4} />);
    const link = screen.getByRole("link", { name: /4 possible transfers between your accounts to review/ });
    expect(link).toHaveAttribute("href", "/reconciliation#transfers");
    cleanup();
    const { container } = render(<TransferNotice count={0} />);
    expect(container).toBeEmptyDOMElement();
  });
});
