import { SnapTradeForm } from "@/components/SnapTradeForm";
import { SnapTradeSyncPanel } from "@/components/SnapTradeSyncPanel";
import { Nav } from "@/components/Nav";
import { AccountWrapperList } from "@/components/settings/AccountWrapperList";
import { AnalyticsSettingsForm } from "@/components/settings/AnalyticsSettingsForm";
import { MarketDataPanel } from "@/components/settings/MarketDataPanel";
import { thresholdToPercent } from "@/components/settings/settings-api";
import { prisma } from "@/lib/prisma";
import { requireUser } from "@/lib/security/auth";

export const dynamic = "force-dynamic";

const DEFAULT_TIME_ZONE = "Europe/London";
const DEFAULT_THRESHOLD = "0.1";

function supportedTimeZones(): string[] {
  try {
    return Intl.supportedValuesOf("timeZone");
  } catch {
    return [DEFAULT_TIME_ZONE, "UTC"];
  }
}

export default async function SettingsPage() {
  const user = await requireUser();

  const [accounts, benchmarks, settings] = await Promise.all([
    prisma.account.findMany({
      where: { userId: user.id },
      select: { id: true, name: true, accountType: true, currency: true, isActive: true, institution: { select: { name: true } } },
      orderBy: [{ isActive: "desc" }, { name: "asc" }, { id: "asc" }]
    }),
    prisma.benchmark.findMany({
      select: { id: true, code: true, name: true, isDefault: true, marketSymbol: { select: { symbol: true } } },
      orderBy: [{ sortOrder: "asc" }, { code: "asc" }]
    }),
    prisma.userAnalyticsSettings.findUnique({ where: { userId: user.id } })
  ]);

  const defaultBenchmark =
    benchmarks.find((b) => b.id === settings?.defaultBenchmarkId)?.code ?? benchmarks.find((b) => b.isDefault)?.code ?? benchmarks[0]?.code ?? "";

  return (
    <>
      <Nav user={user} />
      <main className="mx-auto max-w-7xl px-6 py-8">
        <h1 className="text-3xl font-semibold">Settings</h1>
        <div className="mt-6 grid gap-6">
          {user.snapTradeClientIdEnc ? <SnapTradeSyncPanel /> : null}
          <SnapTradeForm
            configured={Boolean(user.snapTradeClientIdEnc)}
            authMode={user.snapTradeClientIdEnc ? user.snapTradeAuthMode : "PERSONAL"}
          />
          <AccountWrapperList
            accounts={accounts.map((a) => ({
              id: a.id,
              name: a.name,
              broker: a.institution.name,
              accountType: a.accountType,
              archived: !a.isActive,
              currency: a.currency
            }))}
          />
          {benchmarks.length ? (
            <AnalyticsSettingsForm
              benchmarks={benchmarks.map((b) => ({ code: b.code, name: b.name, symbol: b.marketSymbol.symbol }))}
              initial={{
                defaultBenchmark,
                thresholdPercent: thresholdToPercent(settings?.concentrationThreshold?.toString() ?? DEFAULT_THRESHOLD),
                timeZone: settings?.timeZone ?? DEFAULT_TIME_ZONE
              }}
              timeZones={supportedTimeZones()}
            />
          ) : null}
          {user.role === "ADMIN" ? <MarketDataPanel /> : null}
          <section className="rounded-lg border border-line bg-panel p-5">
            <h2 className="text-lg font-semibold">Data ownership</h2>
            <p className="mt-2 text-sm text-slate-600">
              Export your normalized user data as JSON. Database-level backups are available through Docker scripts.
            </p>
            <a
              className="focus-ring mt-4 inline-block rounded bg-ink px-4 py-2 font-medium text-white"
              href="/api/export"
            >
              Download export
            </a>
          </section>
        </div>
      </main>
    </>
  );
}
