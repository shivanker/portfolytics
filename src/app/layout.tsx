import type { Metadata } from "next";
import { connection } from "next/server";
import "./globals.css";

export const metadata: Metadata = {
  title: "Portfolytics",
  description: "Self-hosted ledger-truth portfolio tracker"
};

/**
 * Every page renders per request: the Content-Security-Policy carries a fresh nonce
 * (`src/proxy.ts`), and Next.js can put it on its inline scripts only when it renders the page
 * for that request. A page prerendered at build time would carry no nonce and its scripts would
 * be blocked.
 */
export default async function RootLayout({ children }: { children: React.ReactNode }) {
  await connection();
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
