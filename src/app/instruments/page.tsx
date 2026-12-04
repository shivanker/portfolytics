import type { InstrumentReviewPage } from "@/lib/listings/types";
import { loadInstrumentReview } from "@/lib/listings/review";
import { prisma } from "@/lib/prisma";
import { requirePageSession } from "@/lib/security/auth";
import { log, safeError } from "@/lib/log";
import { FallbackShell } from "@/components/analytics/shell/FallbackShell";
import { SectionErrorState } from "@/components/analytics/shared/states";
import { InstrumentReview } from "@/components/listings/InstrumentReview";

/** Private: rendered per request, never cached (docs/PRIVACY_MODEL.md "Rules for code" 2). */
export const dynamic = "force-dynamic";

const TITLE = "Instrument prices";
const SUBTITLE = "Which market listing prices each of your instruments. Your choices apply to your portfolio only.";

/**
 * Instrument prices (docs/PLAN.md WP28 "The page"): how each instrument is matched to a market
 * listing, what the user's own trades say about it, and the user's own choices. A Ledger page,
 * server-rendered from `loadInstrumentReview`; every change goes through the listing routes.
 */
export default async function InstrumentsPage() {
  const { user, vault } = await requirePageSession();
  let page: InstrumentReviewPage;
  try {
    page = await loadInstrumentReview(prisma, vault);
  } catch (error) {
    log.error("analytics.page_failed", { page: "instruments", userId: user.id, error: safeError(error) });
    return (
      <FallbackShell user={user} title={TITLE} subtitle={SUBTITLE}>
        <SectionErrorState name="instrument prices" error={{ message: "Something went wrong while loading how your instruments are priced.", lastSuccessfulAt: null }} />
      </FallbackShell>
    );
  }
  return (
    <FallbackShell user={user} title={TITLE} subtitle={SUBTITLE}>
      <InstrumentReview page={page} />
    </FallbackShell>
  );
}
