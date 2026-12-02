import { and, eq } from "drizzle-orm";
import { APIError, createAuthMiddleware, isAPIError } from "better-auth/api";
import type { Db } from "@paperclipai/db";
import { authAccounts } from "@paperclipai/db";
import type { AuditAction, AuditOutcome } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { recordAuditEvent } from "../services/audit-logs.js";
import type { AuthSecurityConfig } from "./auth-security-config.js";
import { loginThrottle } from "./login-throttle.js";
import { hashPasswordArgon2id, needsPasswordRehash } from "./password-hash.js";
import { decideSignup, INVITE_TOKEN_HEADER } from "./signup-policy.js";

/**
 * better-auth `hooks.before` / `hooks.after` that add Paperclip's account
 * security on top of better-auth's own endpoints:
 *
 * - sign-up: the signup policy (invite-only by default)
 * - sign-in: shared lockout (auth_login_throttle), argon2id re-hash of legacy hashes
 * - audit_logs rows for sign-in/up/out, lockouts, session revocation,
 *   password reset requests, password changes and 2FA changes
 *
 * The client IP comes from `CLIENT_IP_HEADER`, which `createBetterAuthHandler`
 * overwrites from Express `req.ip` (trust-proxy aware) on every request, so a
 * client cannot supply it.
 */

export const CLIENT_IP_HEADER = "x-paperclip-client-ip";

type HookContext = {
  path?: string;
  body?: unknown;
  headers?: Headers;
  request?: Request;
  context: {
    returned?: unknown;
    newSession?: { user?: { id?: string; email?: string } | null; session?: { id?: string } | null } | null;
    session?: { user?: { id?: string } | null; session?: { id?: string } | null } | null;
  };
};

function header(ctx: HookContext, name: string): string | null {
  return ctx.headers?.get(name) ?? ctx.request?.headers.get(name) ?? null;
}

function bodyString(ctx: HookContext, key: string): string | null {
  const body = ctx.body;
  if (!body || typeof body !== "object") return null;
  const value = (body as Record<string, unknown>)[key];
  return typeof value === "string" ? value : null;
}

function emailDomain(email: string | null): string | null {
  if (!email) return null;
  const at = email.lastIndexOf("@");
  return at >= 0 ? email.slice(at + 1).toLowerCase().slice(0, 253) : null;
}

function failed(ctx: HookContext): boolean {
  return isAPIError(ctx.context.returned);
}

export function buildAuthSecurityHooks(input: {
  db: Db;
  secret: string;
  security: AuthSecurityConfig;
  firstAdminClaimAllowed: boolean;
}) {
  const { db, security } = input;
  const throttle = loginThrottle(db, input.secret);

  const audit = (ctx: HookContext, action: AuditAction, fields: {
    userId?: string | null;
    outcome?: AuditOutcome;
    details?: Record<string, unknown>;
  } = {}) => recordAuditEvent(db, {
    companyId: null,
    actorType: fields.userId ? "user" : "anonymous",
    actorUserId: fields.userId ?? null,
    action,
    resourceType: fields.userId ? "user" : null,
    resourceId: fields.userId ?? null,
    outcome: fields.outcome ?? "success",
    ip: header(ctx, CLIENT_IP_HEADER),
    userAgent: header(ctx, "user-agent"),
    details: fields.details ?? null,
  });

  const before = createAuthMiddleware(async (rawCtx) => {
    const ctx = rawCtx as unknown as HookContext;
    if (ctx.path === "/sign-up/email") {
      const decision = await decideSignup(db, {
        mode: security.signupMode,
        inviteToken: header(ctx, INVITE_TOKEN_HEADER),
        email: bodyString(ctx, "email"),
        firstAdminClaimAllowed: input.firstAdminClaimAllowed,
      });
      if (!decision.allowed) {
        await audit(ctx, "auth.sign_up", {
          outcome: "denied",
          details: { reason: decision.reason, emailDomain: emailDomain(bodyString(ctx, "email")) },
        });
        throw new APIError("FORBIDDEN", {
          message: decision.reason === "disabled" ? "Sign-up is disabled" : "Sign-up requires a valid invitation",
          code: "SIGNUP_NOT_ALLOWED",
        });
      }
      return;
    }
    if (ctx.path === "/sign-in/email") {
      const locked = await throttle.lockedUntil([
        { kind: "login_email", value: bodyString(ctx, "email") ?? "" },
        { kind: "login_ip", value: header(ctx, CLIENT_IP_HEADER) ?? "" },
      ]);
      if (locked) {
        await audit(ctx, "auth.lockout", {
          outcome: "denied",
          details: { emailDomain: emailDomain(bodyString(ctx, "email")), lockedUntil: locked.toISOString() },
        });
        throw new APIError("TOO_MANY_REQUESTS", {
          message: "Too many sign-in attempts. Try again later.",
          code: "TOO_MANY_SIGN_IN_ATTEMPTS",
        });
      }
    }
  });

  const after = createAuthMiddleware(async (rawCtx) => {
    const ctx = rawCtx as unknown as HookContext;
    try {
      switch (ctx.path) {
        case "/sign-in/email": {
          const email = bodyString(ctx, "email");
          const returned = ctx.context.returned;
          if (isAPIError(returned)) {
            // 401 = wrong email or password. 403 (unverified email) means the password was right.
            if (returned.statusCode === 401) {
              const locked = await throttle.recordFailure([
                { kind: "login_email", value: email ?? "" },
                { kind: "login_ip", value: header(ctx, CLIENT_IP_HEADER) ?? "" },
              ]);
              await audit(ctx, "auth.sign_in_failed", { outcome: "failure", details: { emailDomain: emailDomain(email) } });
              if (locked.length > 0) {
                await audit(ctx, "auth.lockout", {
                  outcome: "denied",
                  details: { emailDomain: emailDomain(email), subjects: locked.map((subject) => subject.kind) },
                });
              }
            }
            return;
          }
          const userId = ctx.context.newSession?.user?.id ?? null;
          if (email) await throttle.recordSuccess(email);
          if (!userId) {
            // Password accepted but a second factor is still required: the sign-in is
            // recorded when /two-factor/verify-* creates the session.
            return;
          }
          await audit(ctx, "auth.sign_in", { userId, details: { method: "password" } });
          await rehashLegacyPassword(db, userId, bodyString(ctx, "password"));
          return;
        }
        case "/two-factor/verify-totp":
        case "/two-factor/verify-backup-code":
        case "/two-factor/verify-otp": {
          const method = ctx.path.slice("/two-factor/verify-".length);
          if (failed(ctx)) {
            await audit(ctx, "auth.two_factor_failed", { outcome: "failure", details: { method } });
            return;
          }
          const userId = ctx.context.newSession?.user?.id ?? ctx.context.session?.user?.id ?? null;
          await audit(ctx, "auth.sign_in", { userId, details: { method: `password+${method}` } });
          return;
        }
        case "/sign-up/email": {
          if (failed(ctx)) return;
          await audit(ctx, "auth.sign_up", { userId: ctx.context.newSession?.user?.id ?? null });
          return;
        }
        case "/sign-out":
          await audit(ctx, "auth.sign_out", { userId: ctx.context.session?.user?.id ?? null });
          return;
        case "/revoke-sessions":
        case "/revoke-other-sessions":
          if (failed(ctx)) return;
          await audit(ctx, "auth.sessions_revoked", {
            userId: ctx.context.session?.user?.id ?? null,
            details: { scope: ctx.path === "/revoke-sessions" ? "all" : "others" },
          });
          return;
        case "/request-password-reset":
          await audit(ctx, "auth.password_reset_requested", { details: { emailDomain: emailDomain(bodyString(ctx, "email")) } });
          return;
        case "/change-password":
          await audit(ctx, "auth.password_changed", {
            userId: ctx.context.session?.user?.id ?? null,
            outcome: failed(ctx) ? "failure" : "success",
          });
          return;
        case "/two-factor/enable":
        case "/two-factor/disable":
          if (failed(ctx)) return;
          await audit(ctx, ctx.path === "/two-factor/enable" ? "auth.two_factor_enabled" : "auth.two_factor_disabled", {
            userId: ctx.context.session?.user?.id ?? null,
          });
          return;
        default:
          return;
      }
    } catch (error) {
      // Security bookkeeping must not turn a completed auth action into an error.
      logger.warn({ err: error instanceof Error ? error.message : String(error), path: ctx.path }, "auth security after-hook failed");
    }
  });

  return { before, after, throttle };
}

async function rehashLegacyPassword(db: Db, userId: string, password: string | null): Promise<void> {
  if (!password) return;
  const account = await db
    .select({ id: authAccounts.id, password: authAccounts.password })
    .from(authAccounts)
    .where(and(eq(authAccounts.userId, userId), eq(authAccounts.providerId, "credential")))
    .then((rows) => rows[0] ?? null);
  if (!account?.password || !needsPasswordRehash(account.password)) return;
  const upgraded = await hashPasswordArgon2id(password);
  await db
    .update(authAccounts)
    .set({ password: upgraded, updatedAt: new Date() })
    .where(and(eq(authAccounts.id, account.id), eq(authAccounts.password, account.password)));
}
