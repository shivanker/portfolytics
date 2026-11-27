import crypto from "node:crypto";
import { env } from "@/lib/env";

// SnapTrade deprecated the /api/v1 path prefix on 2026-06-12; the canonical
// paths live at the API root and the signature must cover the path as requested.
const baseUrl = "https://api.snaptrade.com";
const requestTimeoutMs = 30_000;

export type SnapTradeCredentials = {
  clientId: string;
  consumerKey: string;
};

export type SnapTradeUserAuth =
  | { mode: "PERSONAL" }
  | { mode: "COMMERCIAL"; userId: string; userSecret: string };

function userAuthQuery(auth: SnapTradeUserAuth): Record<string, string> {
  // Personal keys identify their owner; even empty user fields must be omitted.
  return auth.mode === "PERSONAL" ? {} : { userId: auth.userId, userSecret: auth.userSecret };
}

export type SnapTradeRawResponse = {
  body: string;
  requestId: string | null;
};

export class SnapTradeRequestError extends Error {
  readonly status = 502;

  constructor(
    readonly upstreamStatus: number,
    readonly requestId: string | null,
    readonly upstreamCode: string | null,
    readonly detail: string | null
  ) {
    super(`SnapTrade request failed (${upstreamStatus})${upstreamCode ? ` [${upstreamCode}]` : ""}${detail ? `: ${detail}` : ""}`);
    this.name = "SnapTradeRequestError";
  }
}

function errorReference(value: unknown): string | null {
  const text = typeof value === "number" ? String(value) : value;
  return typeof text === "string" && /^[a-zA-Z0-9._-]{1,128}$/.test(text) ? text : null;
}

function errorDetails(body: string, sensitiveValues: string[]) {
  let parsed: Record<string, unknown>;
  try {
    const value: unknown = JSON.parse(body);
    if (!value || typeof value !== "object" || Array.isArray(value)) return { code: null, detail: null };
    parsed = value as Record<string, unknown>;
  } catch {
    // An HTML proxy error is not a useful or safe user-facing diagnostic.
    return { code: null, detail: null };
  }

  const candidate = parsed.detail ?? parsed.message;
  let detail = typeof candidate === "string" ? candidate : null;
  const variants = sensitiveValues.filter(Boolean).flatMap(value => [
    value, encodeURIComponent(value), encodeURI(value), JSON.stringify(value).slice(1, -1)
  ]).sort((left, right) => right.length - left.length);
  if (detail) {
    for (const secret of variants) detail = detail.split(secret).join("[redacted]");
    detail = detail.replace(/https?:\/\/\S+/gi, "[redacted URL]").replace(/[\r\n\t]+/g, " ").slice(0, 500);
  }
  const code = errorReference(parsed.code);
  return { code: code && !variants.some(secret => code.includes(secret)) ? code : null, detail };
}

type JsonObject = Record<string, unknown>;

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as JsonObject)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, nested]) => [key, sortJson(nested)])
    );
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortJson(value));
}

export function snapTradeSignature(params: {
  consumerKey: string;
  path: string;
  query: string;
  body?: unknown;
}) {
  const payload = canonicalJson({
    content:
      params.body === undefined ||
      params.body === null ||
      (typeof params.body === "object" && Object.keys(params.body as object).length === 0)
        ? null
        : params.body,
    path: params.path,
    query: params.query
  });

  // Match the official TypeScript SDK's requestAfterHook: encode the key once
  // for signing, while retaining the original credential for encrypted storage.
  return crypto.createHmac("sha256", encodeURI(params.consumerKey)).update(payload).digest("base64");
}

// SnapTrade verifies the signature over the query string. Sorting parameters
// keeps the signed and sent strings identical however the server reconstructs
// them, and leaves the previously verified control-plane queries unchanged.
export function buildSignedQuery(params: Record<string, string | undefined>): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params).sort(([left], [right]) =>
    left.localeCompare(right)
  )) {
    if (value !== undefined) query.append(key, value);
  }
  return query.toString();
}

export function isSnapTradeAuthError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const upstreamStatus = (error as { upstreamStatus?: unknown }).upstreamStatus;
  return upstreamStatus === 401 || upstreamStatus === 403;
}

async function snapTradeFetch(params: {
  credentials: SnapTradeCredentials;
  method: "GET" | "POST";
  path: string;
  query?: Record<string, string | undefined>;
  body?: JsonObject;
}): Promise<{ body: string; requestId: string | null }> {
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const queryString = buildSignedQuery({
    ...params.query,
    clientId: params.credentials.clientId,
    timestamp
  });
  const signature = snapTradeSignature({
    consumerKey: params.credentials.consumerKey,
    path: params.path,
    query: queryString,
    body: params.body
  });

  let response: Response;
  try {
    response = await fetch(`${baseUrl}${params.path}?${queryString}`, {
      method: params.method,
      headers: {
        "Content-Type": "application/json",
        Signature: signature
      },
      body: params.body ? JSON.stringify(params.body) : undefined,
      signal: AbortSignal.timeout(requestTimeoutMs)
    });
  } catch (error) {
    throw Object.assign(
      new Error(
        `SnapTrade request to ${params.path} failed before a response: ${
          error instanceof Error ? error.message : String(error)
        }`
      ),
      { status: 502 }
    );
  }

  const body = await response.text();
  if (!response.ok) {
    const { code, detail } = errorDetails(body, [
      params.credentials.clientId, params.credentials.consumerKey, signature,
      params.query?.userId ?? "", params.query?.userSecret ?? ""
    ]);
    throw new SnapTradeRequestError(
      response.status, errorReference(response.headers.get("x-request-id")), code, detail
    );
  }

  return { body, requestId: response.headers.get("x-request-id") };
}

async function snapTradeRequest<T>(params: {
  credentials: SnapTradeCredentials;
  method: "GET" | "POST";
  path: string;
  query?: Record<string, string | undefined>;
  body?: JsonObject;
}): Promise<T> {
  const { body } = await snapTradeFetch(params);
  return JSON.parse(body) as T;
}

export async function checkSnapTradeStatus(credentials: SnapTradeCredentials) {
  return snapTradeRequest<{ version: number; timestamp: string; online: boolean }>({
    credentials,
    method: "GET",
    path: "/"
  });
}

export async function getSnapTradeClientInfo(credentials: SnapTradeCredentials) {
  // Unlike the public status probe, this validates signed credentials. It reads
  // client configuration rather than financial data that requires raw storage.
  return snapTradeRequest<unknown>({
    credentials,
    method: "GET",
    path: "/snapTrade/partners"
  });
}

export async function registerSnapTradeUser(credentials: SnapTradeCredentials, userId: string) {
  return snapTradeRequest<{ userId: string; userSecret: string }>({
    credentials,
    method: "POST",
    path: "/snapTrade/registerUser",
    body: { userId }
  });
}

export async function generateConnectionPortalUrl(params: {
  credentials: SnapTradeCredentials;
  auth: SnapTradeUserAuth;
  broker?: string;
}) {
  return snapTradeRequest<{ redirectURI: string; sessionId: string }>({
    credentials: params.credentials,
    method: "POST",
    path: "/snapTrade/login",
    query: userAuthQuery(params.auth),
    body: {
      broker: params.broker,
      connectionType: "read",
      immediateRedirect: true,
      customRedirect: `${env.APP_URL}/settings`,
      connectionPortalVersion: "v4"
    }
  });
}

// Data-plane reads return the exact response text so callers can persist the
// raw payload before any parsing or normalization.
export async function listSnapTradeAccountsRaw(params: {
  credentials: SnapTradeCredentials;
  auth: SnapTradeUserAuth;
}): Promise<SnapTradeRawResponse> {
  return snapTradeFetch({
    credentials: params.credentials,
    method: "GET",
    path: "/accounts",
    query: userAuthQuery(params.auth)
  });
}

export async function listSnapTradeAccountActivitiesRaw(params: {
  credentials: SnapTradeCredentials;
  auth: SnapTradeUserAuth;
  accountId: string;
  startDate?: string;
  endDate?: string;
  offset?: number;
  limit?: number;
}): Promise<SnapTradeRawResponse> {
  return snapTradeFetch({
    credentials: params.credentials,
    method: "GET",
    path: `/accounts/${encodeURIComponent(params.accountId)}/activities`,
    query: {
      ...userAuthQuery(params.auth),
      startDate: params.startDate,
      endDate: params.endDate,
      offset: params.offset === undefined ? undefined : String(params.offset),
      limit: params.limit === undefined ? undefined : String(params.limit)
    }
  });
}

export async function listSnapTradeAccountPositionsRaw(params: {
  credentials: SnapTradeCredentials;
  auth: SnapTradeUserAuth;
  accountId: string;
}): Promise<SnapTradeRawResponse> {
  return snapTradeFetch({
    credentials: params.credentials,
    method: "GET",
    path: `/accounts/${encodeURIComponent(params.accountId)}/positions/all`,
    query: userAuthQuery(params.auth)
  });
}

export async function listSnapTradeAccountBalancesRaw(params: {
  credentials: SnapTradeCredentials;
  auth: SnapTradeUserAuth;
  accountId: string;
}): Promise<SnapTradeRawResponse> {
  return snapTradeFetch({
    credentials: params.credentials,
    method: "GET",
    path: `/accounts/${encodeURIComponent(params.accountId)}/balances`,
    query: userAuthQuery(params.auth)
  });
}
