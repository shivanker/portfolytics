import type { Metadata, Viewport } from "next";
import { connection } from "next/server";
import { MovedPage } from "@/components/MovedPage";
import { currentMove } from "@/lib/security/auth";
import { colors } from "@/lib/ui/tokens";
import "./globals.css";

export const metadata: Metadata = {
  title: "Portfolytics",
  description: "Self-hosted ledger-truth portfolio tracker",
  // iOS reads these when the app is added to the home screen (`src/app/manifest.ts` is what
  // other browsers install from): its name there, and the default status bar above the page.
  appleWebApp: { capable: true, title: "Portfolytics", statusBarStyle: "default" }
};

/** The browser's bar takes the header's colour, as the manifest's `theme_color` does. */
export const viewport: Viewport = { themeColor: colors.panel };

/**
 * Every page renders per request: the Content-Security-Policy carries a fresh nonce
 * (`src/proxy.ts`), and Next.js can put it on its inline scripts only when it renders the page
 * for that request. A page prerendered at build time would carry no nonce and its scripts would
 * be blocked.
 *
 * A signed-in user who has moved to the new version sees the read-only page in place of every
 * page (docs/simplification/IMPLEMENTATION.md R2); their writes are refused on the server.
 */
export default async function RootLayout({ children }: { children: React.ReactNode }) {
  await connection();
  const movedAt = await currentMove();
  return (
    <html lang="en">
      <body>{movedAt ? <MovedPage movedAt={movedAt} /> : children}</body>
    </html>
  );
}
