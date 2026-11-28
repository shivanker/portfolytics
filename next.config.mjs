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
  turbopack: { root },
  experimental: {
    serverActions: {
      bodySizeLimit: "8mb"
    }
  }
};

export default nextConfig;
