import type { RequestHandler } from "express";

/**
 * Requires TOTP 2FA for privileged people (instance admins, company owners and
 * admins) who sign in with a browser session. Until they enroll, every API
 * route except `/api/auth/*` (where enrollment happens) answers 403
 * `two_factor_required`.
 *
 * It is enabled by `PAPERCLIP_AUTH_REQUIRE_ADMIN_2FA` and only applies to
 * `authenticated` deployments, where people sign in with sessions. API keys and
 * agents are not affected; they authenticate without a password.
 */

export const TWO_FACTOR_REQUIRED_CODE = "two_factor_required";

const PRIVILEGED_ROLES = new Set(["owner", "admin"]);

export function isPrivilegedForTwoFactor(actor: Express.Request["actor"]): boolean {
  if (actor.isInstanceAdmin) return true;
  return (actor.memberships ?? []).some(
    (membership) => membership.status === "active" && PRIVILEGED_ROLES.has(membership.membershipRole ?? ""),
  );
}

export function requireAdminTwoFactor(options: { enabled: boolean }): RequestHandler {
  return (req, res, next) => {
    if (!options.enabled) return next();
    const actor = req.actor;
    if (actor?.type !== "board" || actor.source !== "session" || actor.twoFactorEnabled) return next();
    const path = req.originalUrl.split("?")[0] ?? "";
    if (!path.startsWith("/api/") || path.startsWith("/api/auth/")) return next();
    if (!isPrivilegedForTwoFactor(actor)) return next();
    res.status(403).json({
      error: "Set up two-factor authentication to continue",
      code: TWO_FACTOR_REQUIRED_CODE,
    });
  };
}
