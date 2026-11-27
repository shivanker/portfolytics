import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Portfolytics",
  description: "Self-hosted ledger-truth portfolio tracker"
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
