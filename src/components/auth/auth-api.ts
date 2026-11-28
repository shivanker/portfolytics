/** Client helper for the auth routes: JSON in, JSON out, a readable error on failure. */
export type AuthResult<T> = { ok: true; data: T } | { ok: false; status: number; message: string };

export async function postAuth<T = Record<string, unknown>>(path: string, body: unknown, fetchImpl: typeof fetch = fetch): Promise<AuthResult<T>> {
  let response: Response;
  try {
    response = await fetchImpl(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      credentials: "same-origin"
    });
  } catch {
    return { ok: false, status: 0, message: "Could not reach the server. Check your connection and try again." };
  }
  let data: unknown = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response.ok) {
    const message = typeof data === "object" && data !== null && typeof (data as { error?: unknown }).error === "string" ? (data as { error: string }).error : "Something went wrong";
    return { ok: false, status: response.status, message };
  }
  return { ok: true, data: data as T };
}

/** Matches PASSWORD_MIN_LENGTH in src/lib/security/ceremony.ts (the server enforces it). */
export const PASSWORD_MIN_LENGTH = 12;
