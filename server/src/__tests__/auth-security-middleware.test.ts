import express from "express";
import request from "supertest";
import { hashPassword as legacyScryptHash } from "better-auth/crypto";
import { describe, expect, it } from "vitest";
import { corsAllowlist, parseCorsOrigins } from "../middleware/cors-allowlist.js";
import { resolveSecurityHeadersOptions, securityHeaders } from "../middleware/security-headers.js";
import { requireAdminTwoFactor, TWO_FACTOR_REQUIRED_CODE } from "../middleware/require-admin-two-factor.js";
import { hashPasswordArgon2id, needsPasswordRehash, verifyPasswordHash } from "../auth/password-hash.js";
import { LOGIN_THROTTLE_POLICIES, lockDurationMs, throttleKeyHash } from "../auth/login-throttle.js";
import { firstSignupAdminClaimAllowed, resolveAuthSecurityConfig, resolveSessionLifetime } from "../auth/auth-security-config.js";
import { sessionPastAbsoluteMaxAge } from "../auth/better-auth.js";

type Actor = Express.Request["actor"];

function appWith(...handlers: express.RequestHandler[]) {
  const app = express();
  for (const handler of handlers) app.use(handler);
  app.all("/{*any}", (_req, res) => res.json({ ok: true }));
  return app;
}

describe("security headers", () => {
  it("sets the baseline headers and leaves scripts unrestricted by default", async () => {
    const res = await request(appWith(securityHeaders())).get("/api/health");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-frame-options"]).toBe("SAMEORIGIN");
    expect(res.headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
    expect(res.headers["content-security-policy"]).toBe("frame-ancestors 'self'; base-uri 'self'; object-src 'none'");
    expect(res.headers["strict-transport-security"]).toBeUndefined();
  });

  it("sends HSTS on HTTPS requests behind a trusted proxy", async () => {
    const app = express();
    app.set("trust proxy", true);
    app.use(securityHeaders());
    app.get("/", (_req, res) => res.end());
    const res = await request(app).get("/").set("x-forwarded-proto", "https");
    expect(res.headers["strict-transport-security"]).toBe("max-age=15552000; includeSubDomains");
  });

  it("validates operator overrides", () => {
    expect(resolveSecurityHeadersOptions({ PAPERCLIP_FRAME_ANCESTORS: "https://teams.microsoft.com" }).frameAncestors)
      .toBe("https://teams.microsoft.com");
    expect(() => resolveSecurityHeadersOptions({ PAPERCLIP_FRAME_ANCESTORS: "'self'; script-src *" })).toThrow();
    expect(() => resolveSecurityHeadersOptions({ PAPERCLIP_CSP: "default-src 'self'\r\nX-Injected: 1" })).toThrow();
  });
});

describe("CORS allow-list", () => {
  const app = appWith(corsAllowlist(parseCorsOrigins("https://ops.example.com")));

  it("answers allow-listed origins with credentialed CORS and never a wildcard", async () => {
    const res = await request(app).get("/api/companies").set("origin", "https://ops.example.com");
    expect(res.headers["access-control-allow-origin"]).toBe("https://ops.example.com");
    expect(res.headers["access-control-allow-credentials"]).toBe("true");
    const preflight = await request(app).options("/api/companies")
      .set("origin", "https://ops.example.com").set("access-control-request-method", "POST");
    expect(preflight.status).toBe(204);
    expect(preflight.headers["access-control-allow-methods"]).toContain("POST");
  });

  it("sends no CORS headers to other origins", async () => {
    const res = await request(app).get("/api/companies").set("origin", "https://evil.example");
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    expect(res.headers.vary).toContain("Origin");
  });

  it("rejects malformed allow-list entries at startup", () => {
    expect(() => parseCorsOrigins("https://ok.example, not a url")).toThrow();
    expect(() => parseCorsOrigins("https://ok.example/path")).toThrow();
    expect(() => parseCorsOrigins("ftp://ok.example")).toThrow();
    expect(parseCorsOrigins(" https://A.example ,http://b.example:8080 ")).toEqual(["https://a.example", "http://b.example:8080"]);
  });
});

describe("admin two-factor requirement", () => {
  const withActor = (actor: Actor): express.RequestHandler => (req, _res, next) => {
    req.actor = actor;
    next();
  };
  const admin: Actor = {
    type: "board", userId: "u1", source: "session", twoFactorEnabled: false,
    memberships: [{ companyId: "c1", membershipRole: "admin", status: "active" }],
  };

  it("blocks privileged session users without 2FA from the API, except the auth endpoints", async () => {
    const app = appWith(withActor(admin), requireAdminTwoFactor({ enabled: true }));
    const blocked = await request(app).get("/api/companies");
    expect(blocked.status).toBe(403);
    expect(blocked.body.code).toBe(TWO_FACTOR_REQUIRED_CODE);
    expect((await request(app).post("/api/auth/two-factor/enable")).status).toBe(200);
    expect((await request(app).get("/")).status).toBe(200);
  });

  it("lets enrolled admins, ordinary members, agents and API keys through", async () => {
    const pass = async (actor: Actor) =>
      (await request(appWith(withActor(actor), requireAdminTwoFactor({ enabled: true }))).get("/api/companies")).status;
    expect(await pass({ ...admin, twoFactorEnabled: true })).toBe(200);
    expect(await pass({ ...admin, memberships: [{ companyId: "c1", membershipRole: "operator", status: "active" }] })).toBe(200);
    expect(await pass({ ...admin, source: "board_key" })).toBe(200);
    expect(await pass({ type: "agent", agentId: "a1", companyId: "c1", source: "agent_jwt" })).toBe(200);
    expect(await pass({ ...admin, memberships: [], isInstanceAdmin: true })).toBe(403);
  });

  it("does nothing when disabled", async () => {
    const app = appWith(withActor(admin), requireAdminTwoFactor({ enabled: false }));
    expect((await request(app).get("/api/companies")).status).toBe(200);
  });
});

describe("password hashing", () => {
  it("hashes with argon2id and verifies both argon2id and legacy scrypt hashes", async () => {
    const hash = await hashPasswordArgon2id("correct horse");
    expect(hash.startsWith("$argon2id$")).toBe(true);
    expect(await verifyPasswordHash({ hash, password: "correct horse" })).toBe(true);
    expect(await verifyPasswordHash({ hash, password: "wrong horse" })).toBe(false);
    const legacy = await legacyScryptHash("correct horse");
    expect(await verifyPasswordHash({ hash: legacy, password: "correct horse" })).toBe(true);
    expect(await verifyPasswordHash({ hash: legacy, password: "nope" })).toBe(false);
    expect(await verifyPasswordHash({ hash: "garbage", password: "x" })).toBe(false);
    expect(needsPasswordRehash(legacy)).toBe(true);
    expect(needsPasswordRehash(hash)).toBe(false);
    expect(needsPasswordRehash("$argon2id$v=19$m=4096,t=1,p=1$abc$def")).toBe(true);
  });
});

describe("login throttle", () => {
  it("keys by HMAC of the normalized value, never the value itself", () => {
    const a = throttleKeyHash("secret", { kind: "login_email", value: " Founder@Example.com " });
    const b = throttleKeyHash("secret", { kind: "login_email", value: "founder@example.com" });
    expect(a).toBe(b);
    expect(a).not.toContain("founder");
    expect(throttleKeyHash("other-secret", { kind: "login_email", value: "founder@example.com" })).not.toBe(a);
    expect(throttleKeyHash("secret", { kind: "login_ip", value: "founder@example.com" })).not.toBe(a);
  });

  it("doubles the lock on repeat lockouts up to the cap", () => {
    const policy = LOGIN_THROTTLE_POLICIES.login_email;
    expect(lockDurationMs(policy, 1)).toBe(15 * 60_000);
    expect(lockDurationMs(policy, 2)).toBe(30 * 60_000);
    expect(lockDurationMs(policy, 20)).toBe(24 * 60 * 60_000);
  });
});

describe("auth security configuration", () => {
  it("defaults to invite-only sign-up, required admin 2FA, and verification only with email", () => {
    const base = resolveAuthSecurityConfig({ authDisableSignUp: false, deploymentExposure: "private" }, {});
    expect(base).toMatchObject({ signupMode: "invite_only", requireEmailVerification: false, requireAdminTwoFactor: true });
    expect(resolveAuthSecurityConfig({ authDisableSignUp: false, deploymentExposure: "private" }, { PAPERCLIP_AUTH_REQUIRE_ADMIN_2FA: "false" })
      .requireAdminTwoFactor).toBe(false);
    expect(resolveAuthSecurityConfig({ authDisableSignUp: true, deploymentExposure: "private" }, {}).signupMode).toBe("disabled");
    expect(resolveAuthSecurityConfig({ authDisableSignUp: false, deploymentExposure: "private" }, { PAPERCLIP_SMTP_URL: "smtp://x" })
      .requireEmailVerification).toBe(true);
    expect(() => resolveAuthSecurityConfig({ authDisableSignUp: false, deploymentExposure: "private" }, { PAPERCLIP_AUTH_SIGNUP_MODE: "anyone" }))
      .toThrow();
  });

  it("allows the browser first-admin claim only on private instances or with the explicit flag", () => {
    expect(firstSignupAdminClaimAllowed({ deploymentMode: "authenticated", deploymentExposure: "private", allowFirstSignupAdmin: false })).toBe(true);
    expect(firstSignupAdminClaimAllowed({ deploymentMode: "authenticated", deploymentExposure: "public", allowFirstSignupAdmin: false })).toBe(false);
    expect(firstSignupAdminClaimAllowed({ deploymentMode: "authenticated", deploymentExposure: "public", allowFirstSignupAdmin: true })).toBe(true);
    expect(firstSignupAdminClaimAllowed({ deploymentMode: "local_trusted", deploymentExposure: "private", allowFirstSignupAdmin: true })).toBe(false);
  });
});

describe("session lifetime", () => {
  it("defaults to a 12-hour idle timeout with hourly rolling refresh and a 7-day cap", () => {
    expect(resolveSessionLifetime({})).toEqual({
      sessionIdleSeconds: 12 * 3600,
      sessionMaxAgeSeconds: 7 * 86_400,
      sessionUpdateAgeSeconds: 3600,
    });
    expect(resolveSessionLifetime({ PAPERCLIP_SESSION_IDLE_HOURS: "1", PAPERCLIP_SESSION_MAX_DAYS: "1" }).sessionUpdateAgeSeconds).toBe(900);
    expect(() => resolveSessionLifetime({ PAPERCLIP_SESSION_IDLE_HOURS: "0" })).toThrow();
    expect(() => resolveSessionLifetime({ PAPERCLIP_SESSION_IDLE_HOURS: "200", PAPERCLIP_SESSION_MAX_DAYS: "1" })).toThrow();
  });

  it("ends a session 7 days after sign-in however active it was", () => {
    const now = Date.parse("2026-12-10T00:00:00.000Z");
    expect(sessionPastAbsoluteMaxAge("2026-12-04T00:00:00.000Z", now)).toBe(false);
    expect(sessionPastAbsoluteMaxAge("2026-12-02T23:59:00.000Z", now)).toBe(true);
    expect(sessionPastAbsoluteMaxAge(null, now)).toBe(false);
    expect(sessionPastAbsoluteMaxAge("not a date", now)).toBe(true);
  });
});
