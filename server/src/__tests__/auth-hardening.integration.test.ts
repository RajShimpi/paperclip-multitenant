/**
 * Account security through the real Better Auth mount, Drizzle schema and a
 * migrated Postgres: argon2id hashing and legacy re-hash, invite-only sign-up,
 * shared lockout, password reset, and the audit rows each step leaves behind.
 */

import { createHash, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { hashPassword as legacyScryptHash } from "better-auth/crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  auditLogs,
  authAccounts,
  authLoginThrottle,
  authUsers,
  companies,
  createDb,
  instanceUserRoles,
  invites,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { createBetterAuthHandler, createBetterAuthInstance } from "../auth/better-auth.js";
import { CLIENT_IP_HEADER } from "../auth/auth-security-hooks.js";
import { INVITE_TOKEN_HEADER } from "../auth/signup-policy.js";
import { setEmailTransportForTests, type EmailMessage, type EmailTransport } from "../services/email/transport.js";
import type { Config } from "../config.js";

const ORIGIN = "http://127.0.0.1:41998";
const PASSWORD = "correct-horse-battery-staple";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

function testConfig(): Config {
  return {
    deploymentMode: "authenticated",
    deploymentExposure: "private",
    authBaseUrlMode: "explicit",
    authPublicBaseUrl: ORIGIN,
    authDisableSignUp: false,
    allowedHostnames: ["127.0.0.1"],
    port: 41998,
  } as unknown as Config;
}

class CapturingTransport implements EmailTransport {
  readonly kind = "outbox" as const;
  readonly configured = true;
  readonly sent: EmailMessage[] = [];
  async send(message: EmailMessage) {
    this.sent.push(message);
  }
}

describeEmbeddedPostgres("account security hardening", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db!: ReturnType<typeof createDb>;
  let app!: express.Express;
  const mail = new CapturingTransport();
  const savedEnv = { ...process.env };

  const signUp = (email: string, headers: Record<string, string> = {}) =>
    request(app).post("/api/auth/sign-up/email").set("origin", ORIGIN).set(headers)
      .send({ email, password: PASSWORD, name: email.split("@")[0] });
  const signIn = (email: string, password: string, headers: Record<string, string> = {}) =>
    request(app).post("/api/auth/sign-in/email").set("origin", ORIGIN).set(headers).send({ email, password });
  const auditActions = async () => (await db.select().from(auditLogs)).map((row) => row.action);

  beforeAll(async () => {
    process.env.BETTER_AUTH_SECRET = "better-auth-secret-for-hardening-tests";
    process.env.PAPERCLIP_AUTH_RATE_LIMIT_ENABLED = "false";
    delete process.env.PAPERCLIP_AUTH_SIGNUP_MODE;
    delete process.env.PAPERCLIP_EMAIL_TRANSPORT;
    delete process.env.PAPERCLIP_SMTP_URL;
    setEmailTransportForTests(mail);
    database = await startEmbeddedPostgresTestDatabase("paperclip-auth-hardening-");
    db = createDb(database.connectionString);
    const auth = createBetterAuthInstance(db, testConfig(), [ORIGIN]);
    app = express();
    app.set("trust proxy", false);
    app.all("/api/auth/{*authPath}", createBetterAuthHandler(auth));
  }, 60_000);

  afterAll(async () => {
    setEmailTransportForTests(null);
    process.env = savedEnv;
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  it("lets the first person sign up while the instance has no admin, and stores an argon2id hash", async () => {
    const res = await signUp("founder@example.com");
    expect(res.status).toBe(200);
    const [account] = await db.select().from(authAccounts);
    expect(account?.password?.startsWith("$argon2id$v=19$m=19456,t=2,p=1$")).toBe(true);
    expect(await auditActions()).toContain("auth.sign_up");
    // The verification email went out through the configured transport, and no log row holds its link.
    expect(mail.sent.some((message) => message.kind === "verify_email" && message.to === "founder@example.com")).toBe(true);
    const audit = JSON.stringify(await db.select().from(auditLogs));
    expect(audit).not.toContain(PASSWORD);
  });

  it("requires a valid invite once an admin exists", async () => {
    const [founder] = await db.select().from(authUsers).where(eq(authUsers.email, "founder@example.com"));
    await db.insert(instanceUserRoles).values({ userId: founder!.id, role: "instance_admin" });

    const blocked = await signUp("stranger@example.com");
    expect(blocked.status).toBe(403);
    expect(blocked.body?.code).toBe("SIGNUP_NOT_ALLOWED");

    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Invite Co", issuePrefix: `I${companyId.slice(0, 5).toUpperCase()}` } as typeof companies.$inferInsert);
    const token = `pcp_invite_${randomUUID()}`;
    const expired = `pcp_invite_${randomUUID()}`;
    const revoked = `pcp_invite_${randomUUID()}`;
    const hash = (value: string) => createHash("sha256").update(value).digest("hex");
    await db.insert(invites).values([
      { companyId, tokenHash: hash(token), expiresAt: new Date(Date.now() + 3_600_000) },
      { companyId, tokenHash: hash(expired), expiresAt: new Date(Date.now() - 1_000) },
      { companyId, tokenHash: hash(revoked), expiresAt: new Date(Date.now() + 3_600_000), revokedAt: new Date() },
    ]);

    expect((await signUp("late@example.com", { [INVITE_TOKEN_HEADER]: expired })).status).toBe(403);
    expect((await signUp("late@example.com", { [INVITE_TOKEN_HEADER]: revoked })).status).toBe(403);
    expect((await signUp("late@example.com", { [INVITE_TOKEN_HEADER]: "pcp_invite_made-up" })).status).toBe(403);
    const short = await request(app).post("/api/auth/sign-up/email").set("origin", ORIGIN).set(INVITE_TOKEN_HEADER, token)
      .send({ email: "short@example.com", password: "short-pw-11", name: "Short" });
    expect(short.status).toBe(400);
    const invited = await signUp("invited@example.com", { [INVITE_TOKEN_HEADER]: token });
    expect(invited.status).toBe(200);

    const denied = (await db.select().from(auditLogs)).filter((row) => row.action === "auth.sign_up" && row.outcome === "denied");
    expect(denied.length).toBe(4);
  });

  it("re-hashes a legacy scrypt password with argon2id after the next successful sign-in", async () => {
    const [user] = await db.select().from(authUsers).where(eq(authUsers.email, "invited@example.com"));
    await db.update(authAccounts).set({ password: await legacyScryptHash(PASSWORD) })
      .where(and(eq(authAccounts.userId, user!.id), eq(authAccounts.providerId, "credential")));

    const res = await signIn("invited@example.com", PASSWORD);
    expect(res.status).toBe(200);
    const [account] = await db.select().from(authAccounts)
      .where(and(eq(authAccounts.userId, user!.id), eq(authAccounts.providerId, "credential")));
    expect(account?.password?.startsWith("$argon2id$")).toBe(true);
    // The upgraded hash still accepts the same password.
    expect((await signIn("invited@example.com", PASSWORD)).status).toBe(200);
  });

  it("locks an email after five wrong passwords, even for the right password, and records it", async () => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const wrong = await signIn("founder@example.com", "not-the-password", { [CLIENT_IP_HEADER]: "203.0.113.9" });
      expect(wrong.status).toBe(401);
    }
    const locked = await signIn("founder@example.com", PASSWORD);
    expect(locked.status).toBe(429);
    expect(locked.body?.code).toBe("TOO_MANY_SIGN_IN_ATTEMPTS");
    // An address without an account gets the same lockout behavior after five tries.
    for (let attempt = 0; attempt < 5; attempt += 1) await signIn("nobody@example.com", "x-wrong-password");
    expect((await signIn("nobody@example.com", "x-wrong-password")).status).toBe(429);

    const rows = await db.select().from(auditLogs);
    expect(rows.filter((row) => row.action === "auth.sign_in_failed").length).toBeGreaterThanOrEqual(10);
    expect(rows.some((row) => row.action === "auth.lockout")).toBe(true);
    // The client-supplied IP header is overwritten with the real peer address.
    expect(rows.some((row) => row.ip === "203.0.113.9")).toBe(false);
    // The throttle table stores neither emails nor IPs.
    const throttle = JSON.stringify(await db.select().from(authLoginThrottle));
    expect(throttle).not.toContain("founder@example.com");
    expect(throttle).not.toContain("127.0.0.1");
  });

  it("resets a password with a single-use emailed link and revokes existing sessions", async () => {
    const before = await signIn("invited@example.com", PASSWORD);
    const cookie = (before.headers["set-cookie"] as unknown as string[]).find((value) => value.includes("session_token"))!;

    mail.sent.length = 0;
    const requested = await request(app).post("/api/auth/request-password-reset").set("origin", ORIGIN)
      .send({ email: "invited@example.com", redirectTo: `${ORIGIN}/reset-password` });
    expect(requested.status).toBe(200);
    // Unknown addresses get the same answer, so the endpoint does not reveal accounts.
    const unknown = await request(app).post("/api/auth/request-password-reset").set("origin", ORIGIN)
      .send({ email: "ghost@example.com", redirectTo: `${ORIGIN}/reset-password` });
    expect(unknown.status).toBe(requested.status);
    expect(unknown.body).toEqual(requested.body);

    const email = mail.sent.find((message) => message.kind === "reset_password");
    expect(email?.to).toBe("invited@example.com");
    const resetToken = /reset-password\/([^?\s]+)/.exec(email!.text)?.[1];
    expect(resetToken).toBeTruthy();

    const newPassword = "a-brand-new-long-passphrase";
    const reset = await request(app).post("/api/auth/reset-password").set("origin", ORIGIN)
      .send({ token: resetToken, newPassword });
    expect(reset.status).toBe(200);
    const reused = await request(app).post("/api/auth/reset-password").set("origin", ORIGIN)
      .send({ token: resetToken, newPassword: "yet-another-passphrase-here" });
    expect(reused.status).toBeGreaterThanOrEqual(400);

    expect((await signIn("invited@example.com", PASSWORD)).status).toBe(401);
    expect((await signIn("invited@example.com", newPassword)).status).toBe(200);
    const oldSession = await request(app).get("/api/auth/get-session").set("cookie", cookie);
    expect(oldSession.body).toBeNull();

    const actions = await auditActions();
    expect(actions).toContain("auth.password_reset_requested");
    expect(actions).toContain("auth.password_reset");
  });
});
