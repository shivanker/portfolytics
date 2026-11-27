/**
 * OpenFIGI adapter (TECH_PLAN 2.2). Maps FIGI or ISIN identifiers to exchange listings. The
 * request body carries identifiers only; the optional API key travels in a header and is
 * never stored (the fetch audit keeps the URL, which has no key).
 */
import { DEFAULT_HTTP_POLICY, httpExchange, type Clock, type HttpPolicy, type RateLimiter } from "@/lib/market-data/http";
import type { FigiJob, FigiListing, IdentifierProvider, RawExchange } from "@/lib/market-data/providers/types";

export const OPENFIGI_BATCH_WITHOUT_KEY = 10;
export const OPENFIGI_BATCH_WITH_KEY = 100;

export type OpenFigiProviderOptions = {
  baseUrl: string;
  apiKey?: string;
  fetchImpl: typeof fetch;
  limiter: RateLimiter;
  policy?: HttpPolicy;
  clock?: Clock;
};

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

/**
 * One element per job: listings when found, `[]` when OpenFIGI found no such identifier,
 * and null when the answer is unusable (a per-job error or a malformed element).
 */
export function parseOpenFigiMapping(body: string, jobCount: number): Array<FigiListing[] | null> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== jobCount) return null;
  return parsed.map((element) => {
    if (element === null || typeof element !== "object") return null;
    const entry = element as Record<string, unknown>;
    if (Array.isArray(entry.data)) {
      const listings: FigiListing[] = [];
      for (const item of entry.data) {
        if (item === null || typeof item !== "object") continue;
        const row = item as Record<string, unknown>;
        const ticker = text(row.ticker);
        const exchCode = text(row.exchCode);
        if (!ticker || !exchCode) continue;
        listings.push({
          ticker,
          exchCode,
          name: text(row.name),
          securityType: text(row.securityType),
          marketSector: text(row.marketSector)
        });
      }
      return listings;
    }
    if (typeof entry.warning === "string") return [];
    return null;
  });
}

export function createOpenFigiProvider(options: OpenFigiProviderOptions): IdentifierProvider {
  const policy = options.policy ?? DEFAULT_HTTP_POLICY;
  const batchSize = options.apiKey ? OPENFIGI_BATCH_WITH_KEY : OPENFIGI_BATCH_WITHOUT_KEY;
  const url = `${options.baseUrl.replace(/\/+$/, "")}/v3/mapping`;
  return {
    id: "openfigi",
    async map(jobs: FigiJob[]) {
      const results: Array<FigiListing[] | null> = jobs.map(() => null);
      const raws: RawExchange[] = [];
      let rateLimited = false;
      const errors: string[] = [];
      for (let start = 0; start < jobs.length; start += batchSize) {
        const batch = jobs.slice(start, start + batchSize);
        const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json" };
        if (options.apiKey) headers["X-OPENFIGI-APIKEY"] = options.apiKey;
        const raw = await httpExchange(
          { fetchImpl: options.fetchImpl, limiter: options.limiter, policy, clock: options.clock },
          url,
          { method: "POST", headers, body: JSON.stringify(batch.map((job) => ({ idType: job.idType, idValue: job.idValue }))) }
        );
        raws.push(raw);
        if (raw.status === 429) {
          rateLimited = true;
          errors.push("HTTP 429 Too Many Requests");
          break;
        }
        if (raw.status === null || raw.status < 200 || raw.status >= 300) {
          errors.push(raw.status === null ? `Network error: ${raw.networkError ?? "unknown"}` : `HTTP ${raw.status}`);
          continue;
        }
        const parsed = parseOpenFigiMapping(raw.body ?? "", batch.length);
        if (!parsed) {
          errors.push("Unexpected OpenFIGI body");
          continue;
        }
        parsed.forEach((listings, offset) => {
          results[start + offset] = listings;
        });
      }
      return { results, raw: raws, rateLimited, error: errors.length ? errors.join("; ") : undefined };
    }
  };
}
