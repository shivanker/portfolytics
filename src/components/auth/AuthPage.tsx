import Link from "next/link";
import { BrandMark } from "@/components/Nav";

/** The centred card the sign-in, sign-up, and recovery pages share. */
export function AuthPage({ title, intro, children, footer }: { title: string; intro?: React.ReactNode; children: React.ReactNode; footer?: React.ReactNode }) {
  return (
    <main className="flex min-h-screen items-center justify-center bg-paper px-4 py-10">
      <section className="w-full max-w-md rounded-lg border border-line bg-panel p-8 shadow-sm max-sm:p-5">
        <Link href="/login" className="mb-6 flex items-center gap-[9px] text-[20px] font-bold tracking-[-0.055em] text-ink">
          <BrandMark />
          Portfolytics
        </Link>
        <h1 className="text-2xl font-semibold text-ink">{title}</h1>
        {intro ? <div className="mt-2 text-sm text-muted">{intro}</div> : null}
        {children}
        {footer ? <div className="mt-6 border-t border-line pt-4 text-sm text-muted">{footer}</div> : null}
      </section>
    </main>
  );
}

/** The privacy promise, worded as docs/PRIVACY_MODEL.md requires. */
export function EncryptionNote() {
  return (
    <p>
      Your portfolio data is encrypted with your key; we cannot read it while you are signed out. Only your password or your recovery code can
      unlock it.
    </p>
  );
}
