import crypto from "node:crypto";

/**
 * Checks `Authorization: Bearer <secret>` against the configured cron secret in constant time.
 * With no secret configured every request is refused, so the route is never open by accident.
 */
export function isAuthorizedCronRequest(request: Request, secret: string | undefined): boolean {
  if (!secret) return false;
  const header = request.headers.get("authorization") ?? "";
  const expected = Buffer.from(`Bearer ${secret}`, "utf8");
  const given = Buffer.from(header, "utf8");
  // Hash both sides so the comparison is constant time whatever the lengths.
  const digest = (value: Buffer) => crypto.createHash("sha256").update(value).digest();
  return crypto.timingSafeEqual(digest(given), digest(expected)) && given.length === expected.length;
}
