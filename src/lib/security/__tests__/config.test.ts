import { afterEach, describe, expect, it, vi } from "vitest";
import { knownDeviceCookieAttributes, knownDeviceCookieName, sessionCookieAttributes, sessionCookieKey, sessionCookieName, signUpPolicy } from "@/lib/security/config";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("signUpPolicy", () => {
  it("is closed by default and for unknown values", () => {
    expect(signUpPolicy({})).toEqual({ mode: "closed", inviteCode: null });
    expect(signUpPolicy({ SIGNUP_MODE: "" })).toEqual({ mode: "closed", inviteCode: null });
    expect(signUpPolicy({ SIGNUP_MODE: "OPEN" })).toEqual({ mode: "closed", inviteCode: null });
    expect(signUpPolicy({ SIGNUP_MODE: "anything" })).toEqual({ mode: "closed", inviteCode: null });
  });

  it("opens only when asked", () => {
    expect(signUpPolicy({ SIGNUP_MODE: "open" })).toEqual({ mode: "open", inviteCode: null });
  });

  it("needs an invite code of at least 16 characters, or stays closed", () => {
    expect(signUpPolicy({ SIGNUP_MODE: "invite" })).toEqual({ mode: "closed", inviteCode: null });
    expect(signUpPolicy({ SIGNUP_MODE: "invite", SIGNUP_INVITE_CODE: "short" })).toEqual({ mode: "closed", inviteCode: null });
    expect(signUpPolicy({ SIGNUP_MODE: "invite", SIGNUP_INVITE_CODE: " synthetic-invite-0001 " })).toEqual({ mode: "invite", inviteCode: "synthetic-invite-0001" });
  });
});

describe("cookies", () => {
  it("are HttpOnly and SameSite=Lax, seven days for the session", () => {
    expect(sessionCookieAttributes()).toEqual({ httpOnly: true, sameSite: "lax", secure: false, path: "/", maxAge: 604800 });
    expect(knownDeviceCookieAttributes()).toMatchObject({ httpOnly: true, sameSite: "lax", path: "/api/auth" });
    expect(sessionCookieName()).toBe("portfolytics_session");
  });

  it("are Secure and host-prefixed in production", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(sessionCookieAttributes().secure).toBe(true);
    expect(knownDeviceCookieAttributes().secure).toBe(true);
    expect(sessionCookieName()).toBe("__Host-portfolytics_session");
    expect(knownDeviceCookieName()).toBe("__Secure-portfolytics_device");
  });

  it("a production server refuses the development AUTH_SECRET", () => {
    expect(() => sessionCookieKey()).not.toThrow();
    vi.stubEnv("NODE_ENV", "production");
    expect(() => sessionCookieKey()).toThrow(/AUTH_SECRET/);
  });
});
