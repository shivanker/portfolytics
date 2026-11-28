/**
 * The statement format registry. `detectFormats(content, fileName)` returns every format that
 * recognises the file, most certain first; `getFormat(id)` returns one by id. The upload flow
 * (`src/lib/import/statements.ts`) picks the first detection unless the user chose a format.
 *
 * Order matters only between formats of equal confidence: a broker's own format is listed before
 * the generic CSV, which is the fallback.
 */
import { genericCsv } from "./generic-csv";
import { ibkrActivityStatement } from "./ibkr-activity";
import { trading212Csv } from "./trading212";
import type { Detection, StatementFormat, StatementFormatId } from "./types";

export const STATEMENT_FORMATS: readonly StatementFormat[] = [ibkrActivityStatement, trading212Csv, genericCsv];

export function getFormat(id: string): StatementFormat | null {
  return STATEMENT_FORMATS.find((format) => format.id === id) ?? null;
}

export function isFormatId(value: string): value is StatementFormatId {
  return getFormat(value) !== null;
}

/** Every format that recognises the file, certain detections first, then registry order. */
export function detectFormats(content: string, fileName: string): Array<{ format: StatementFormat; detection: Detection }> {
  const found: Array<{ format: StatementFormat; detection: Detection; order: number }> = [];
  STATEMENT_FORMATS.forEach((format, order) => {
    const detection = format.detect(content, fileName);
    if (detection) found.push({ format, detection, order });
  });
  const rank = (confidence: Detection["confidence"]) => (confidence === "certain" ? 0 : 1);
  return found
    .sort((a, b) => rank(a.detection.confidence) - rank(b.detection.confidence) || a.order - b.order)
    .map(({ format, detection }) => ({ format, detection }));
}

export type { Detection, HeldOutRow, ParsedStatement, SelfCheck, StatementEvidence, StatementFormat, StatementFormatId } from "./types";
export { StatementFormatError } from "./types";
