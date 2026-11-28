/**
 * Next.js instrumentation: runs once when a server instance starts, and on every request error.
 *
 * - `register` first refuses to start a production server whose environment is unusable
 *   (`assertProductionEnvironment` in `src/lib/env.ts`: a missing or default secret, no
 *   database, a preview on the production database; the message names variables only), then
 *   installs the console guard (`src/lib/log.ts`): in production, anything Next.js or a library
 *   writes through `console` (an error that escaped a page, with its message; a warning) becomes
 *   a redacted log line, so docs/PRIVACY_MODEL.md "Rules for code" 5 holds for code outside
 *   `src/` too.
 * - `onRequestError` records an escaped error as its class, code, and location, and what kind
 *   of request it was; never its message or the request's path.
 */
import { assertProductionEnvironment } from "@/lib/env";
import { installConsoleGuard, log, safeError } from "@/lib/log";

export function register(): void {
  assertProductionEnvironment();
  installConsoleGuard();
}

type RequestErrorContext = { routeType: "render" | "route" | "action" | "middleware" | "proxy"; routerKind: "Pages Router" | "App Router" };

export function onRequestError(error: unknown, _request: unknown, context: RequestErrorContext): void {
  log.error("next.request_failed", { routeType: context.routeType, error: safeError(error) });
}
