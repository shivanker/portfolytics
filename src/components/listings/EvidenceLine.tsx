import type { ListingEvidence } from "@/lib/listings/types";

type Look = { mark: string; word: string; tone: string };

/** Mark, screen-reader word, and tone per outcome: never colour alone (✓ agrees, ! disagrees, ? not confirmed). */
export function evidenceLook(outcome: ListingEvidence["outcome"]): Look {
  switch (outcome) {
    case "PASSED":
      return { mark: "✓", word: "Agrees with your trades", tone: "text-gain-ink" };
    case "FAILED":
      return { mark: "!", word: "Disagrees with your trades", tone: "text-loss-ink" };
    case "ERROR":
      return { mark: "!", word: "Not checked", tone: "text-muted" };
    case "NOT_CHECKED":
    case "NOT_FETCHED":
    case "NO_DATA":
    case "NO_CURRENCY":
      return { mark: "?", word: "Not confirmed", tone: "text-muted" };
  }
}

/**
 * One listing's evidence: a mark and the sentence exactly as the server wrote it
 * (`evidenceOf`). The mark carries a word for screen readers, so the outcome never depends on
 * colour.
 */
export function EvidenceLine({ evidence, className = "" }: { evidence: ListingEvidence; className?: string }) {
  const look = evidenceLook(evidence.outcome);
  return (
    <p className={`m-0 flex items-start gap-1.5 whitespace-normal text-left text-compact ${className}`} data-outcome={evidence.outcome}>
      <span aria-hidden="true" className={`mt-px inline-grid h-[16px] w-[16px] flex-none place-items-center rounded-full border text-[10px] font-[700] leading-none ${look.tone} border-current`}>
        {look.mark}
      </span>
      <span className={evidence.outcome === "FAILED" ? "text-loss-ink" : "text-ink"}>
        <span className="sr-only">{look.word}: </span>
        {evidence.sentence}
      </span>
    </p>
  );
}
