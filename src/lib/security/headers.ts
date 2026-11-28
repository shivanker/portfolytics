/**
 * Security headers (review finding 11). Two places apply them:
 *
 * - `src/proxy.ts`, on every page and API request: the Content-Security-Policy. Pages get a
 *   fresh nonce per request (`pageContentSecurityPolicy`), which Next.js reads from the
 *   request's own CSP header and puts on the inline scripts it writes (the React Server
 *   Component payload and bootstrap). API responses get `API_CONTENT_SECURITY_POLICY`, which
 *   allows nothing to load and nothing to frame them.
 * - `next.config.mjs` `headers()`, on every response including static assets:
 *   `STATIC_SECURITY_HEADERS` (no MIME sniffing, no referrer to other sites, no framing for
 *   browsers that predate `frame-ancestors`, HTTPS only, no cross-origin opener, and no
 *   powerful browser features).
 *
 * What the page policy has to allow, and why:
 *
 * - `style-src 'unsafe-inline'`: React writes `style` attributes (the charts position and
 *   colour their marks that way, and so do several layout components), which no nonce can
 *   cover. Styles cannot run code; the risk left is CSS-based page defacement or attribute
 *   probing, which needs an injection sink the application does not have.
 * - `script-src 'strict-dynamic'` with the nonce: scripts the nonced bootstrap loads (Next.js
 *   chunks) run; nothing else does, including any injected inline script or event handler.
 *   `'self'` is listed for browsers without `strict-dynamic` (they ignore the nonce's
 *   restriction and fall back to same-origin scripts).
 * - `img-src data: blob:`: the icon and chart exports. `connect-src 'self'`: the application
 *   fetches only its own API, so injected code could not send data elsewhere by `fetch`.
 * - In development only, `'unsafe-eval'` (React's development build and Fast Refresh evaluate
 *   code) and `ws:` (the dev server's hot reload socket).
 */

/** The page policy for one request. `nonce` is base64 of 16 random bytes. */
export function pageContentSecurityPolicy(nonce: string, development = process.env.NODE_ENV === "development"): string {
  if (!/^[A-Za-z0-9+/]{22}==$/.test(nonce)) throw new Error("A CSP nonce is base64 of 16 bytes");
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${development ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    `connect-src 'self'${development ? " ws: wss:" : ""}`,
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    "object-src 'none'",
    "frame-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'"
  ].join("; ");
}

/** API responses (JSON and the export attachment) load nothing and are never framed. */
export const API_CONTENT_SECURITY_POLICY = "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** A fresh CSP nonce: 16 random bytes, base64. */
export function newCspNonce(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  return Buffer.from(bytes).toString("base64");
}

/** Sent with every response (next.config.mjs `headers()`). */
export const STATIC_SECURITY_HEADERS: ReadonlyArray<{ key: string; value: string }> = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "same-origin" },
  { key: "X-Frame-Options", value: "DENY" },
  // Review 2, finding 11. HTTPS only, for two years, subdomains included (browsers ignore it over
  // plain http, so a local `next start` is unaffected); not preloaded, which would be a lasting
  // commitment for the domain.
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
  // No other site's window keeps a handle to ours (a popup or opener cannot script or navigate it).
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
  // The application uses none of these browser features.
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=(), browsing-topics=()" }
];
