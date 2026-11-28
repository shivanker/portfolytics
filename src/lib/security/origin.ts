/**
 * Cross-site request refusal for mutating API requests (`src/proxy.ts` applies it to every
 * `/api/` request). Browsers send `Origin` on every POST, PUT, PATCH, and DELETE, so a
 * mutating request must carry one, and it must be this deployment's own origin: the origin
 * the request was addressed to (its Host, which a cross-site page cannot set) or APP_URL.
 *
 * This complements `SameSite=Lax` on the session cookie, which already keeps the cookie off
 * cross-site POSTs in current browsers; the check also covers older browsers, same-site
 * subdomains, and requests that need no cookie at all (sign-in and sign-up). Safe methods
 * pass: GET routes must not change state.
 */

const SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

export type OriginVerdict = "ok" | "missing" | "mismatch";

function normalise(origin: string): string | null {
  try {
    const url = new URL(origin);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function checkOrigin(method: string, originHeader: string | null, allowedOrigins: readonly string[]): OriginVerdict {
  if (SAFE_METHODS.has(method.toUpperCase())) return "ok";
  if (!originHeader) return "missing";
  const origin = normalise(originHeader);
  if (!origin) return "mismatch";
  const allowed = allowedOrigins.map(normalise).filter((value): value is string => value !== null);
  return allowed.includes(origin) ? "ok" : "mismatch";
}
