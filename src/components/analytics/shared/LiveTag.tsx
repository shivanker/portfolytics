import type { LiveMark } from "@/lib/analytics/types";
import { liveTagTitle } from "@/components/analytics/shared/live";

/**
 * "Live" beside a figure that ends today and includes live quotes or live exchange rates (WP31,
 * DESIGN_SPEC "Valuation evidence"): the word in the meta text style (pine-muted on the pine
 * surface), with a title naming the time ("Includes live quotes at 15:42."), which screen readers
 * also hear. Renders nothing without live inputs. It never replaces "≈" or "Estimated": a figure
 * that is both shows both. Server and client safe.
 */
export function LiveTag({ live, className = "" }: { live: LiveMark | null | undefined; className?: string }) {
  if (!live || (!live.quote && live.rates.length === 0)) return null;
  const title = liveTagTitle(live);
  return (
    <span className={`text-meta whitespace-nowrap font-[560] tracking-normal ${className}`} title={title} data-live-tag="">
      Live<span className="sr-only">. {title}</span>
    </span>
  );
}
