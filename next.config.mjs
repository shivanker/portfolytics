import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * This checkout can sit inside another repository's directory. Without an explicit root,
 * Next.js infers the workspace root from the outermost lockfile and warns; pin it here.
 */
const root = dirname(fileURLToPath(import.meta.url));

/** @type {import('next').NextConfig} */
const nextConfig = {
  outputFileTracingRoot: root,
  poweredByHeader: false,
  /**
   * Sent with every response, static files included. The Content-Security-Policy is set per
   * request by `src/proxy.ts` (pages need a fresh nonce); see `src/lib/security/headers.ts`,
   * whose `STATIC_SECURITY_HEADERS` these must equal (a unit test checks).
   */
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "same-origin" },
          { key: "X-Frame-Options", value: "DENY" },
          { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
          {
            key: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=(), payment=(), usb=(), serial=(), bluetooth=(), browsing-topics=()"
          }
        ]
      }
    ];
  },
  turbopack: { root }
  // No server actions exist, so Next.js's 1 MB default for their bodies stands. (An earlier
  // "8mb" here could never be reached: the platform refuses request bodies above 4.5 MB.)
};

export default nextConfig;
