import type { Config } from "../config.js";
import { resolveEmailTransportKind } from "../services/email/transport.js";

/**
 * Account-security settings, all from the environment. Every one has a
 * documented default (see .env.example), and deployments set their own policy;
 * Core hardcodes none.
 */

export const SIGNUP_MODES = ["invite_only", "open", "disabled"] as const;
export type SignupMode = (typeof SIGNUP_MODES)[number];

export type AuthSecurityConfig = {
  /** `PAPERCLIP_AUTH_SIGNUP_MODE`. Default `invite_only`, or `disabled` when PAPERCLIP_AUTH_DISABLE_SIGN_UP=true. */
  signupMode: SignupMode;
  /** `PAPERCLIP_AUTH_REQUIRE_EMAIL_VERIFICATION`. Default: on when an email transport is configured. */
  requireEmailVerification: boolean;
  /** `PAPERCLIP_AUTH_REQUIRE_ADMIN_2FA`. Default on (applies in `authenticated` deployments only). */
  requireAdminTwoFactor: boolean;
  /** `PAPERCLIP_ALLOW_FIRST_SIGNUP_ADMIN`. Lets a public instance use the browser first-admin claim. */
  allowFirstSignupAdmin: boolean;
  /** Seconds a password reset link stays valid. */
  resetPasswordTokenSeconds: number;
  /** `PAPERCLIP_SESSION_IDLE_HOURS` (default 12): a session unused this long expires. */
  sessionIdleSeconds: number;
  /** `PAPERCLIP_SESSION_MAX_DAYS` (default 7): a session expires this long after sign-in, however active. */
  sessionMaxAgeSeconds: number;
};

function positiveNumberEnv(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) throw new Error(`${name} must be a positive number`);
  return parsed;
}

export function resolveSessionLifetime(env: NodeJS.ProcessEnv = process.env) {
  const sessionIdleSeconds = Math.round(positiveNumberEnv("PAPERCLIP_SESSION_IDLE_HOURS", env.PAPERCLIP_SESSION_IDLE_HOURS, 12) * 3600);
  const sessionMaxAgeSeconds = Math.round(positiveNumberEnv("PAPERCLIP_SESSION_MAX_DAYS", env.PAPERCLIP_SESSION_MAX_DAYS, 7) * 86_400);
  if (sessionMaxAgeSeconds < sessionIdleSeconds) {
    throw new Error("PAPERCLIP_SESSION_MAX_DAYS must be at least PAPERCLIP_SESSION_IDLE_HOURS");
  }
  return {
    sessionIdleSeconds,
    sessionMaxAgeSeconds,
    // Rolling refresh: extend the idle window at most every hour (or quarter of it).
    sessionUpdateAgeSeconds: Math.min(3600, Math.max(60, Math.floor(sessionIdleSeconds / 4))),
  };
}

function boolEnv(value: string | undefined): boolean | null {
  if (value === undefined) return null;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  throw new Error(`Expected a boolean, got "${value}"`);
}

export function resolveAuthSecurityConfig(
  config: Pick<Config, "authDisableSignUp" | "deploymentExposure">,
  env: NodeJS.ProcessEnv = process.env,
): AuthSecurityConfig {
  const rawMode = env.PAPERCLIP_AUTH_SIGNUP_MODE?.trim().toLowerCase();
  let signupMode: SignupMode;
  if (rawMode) {
    if (!(SIGNUP_MODES as readonly string[]).includes(rawMode)) {
      throw new Error(`PAPERCLIP_AUTH_SIGNUP_MODE must be one of ${SIGNUP_MODES.join(", ")}`);
    }
    signupMode = rawMode as SignupMode;
  } else {
    signupMode = config.authDisableSignUp ? "disabled" : "invite_only";
  }
  const emailConfigured = resolveEmailTransportKind(env) !== "none";
  return {
    signupMode,
    requireEmailVerification: boolEnv(env.PAPERCLIP_AUTH_REQUIRE_EMAIL_VERIFICATION) ?? emailConfigured,
    requireAdminTwoFactor: boolEnv(env.PAPERCLIP_AUTH_REQUIRE_ADMIN_2FA) ?? true,
    allowFirstSignupAdmin: boolEnv(env.PAPERCLIP_ALLOW_FIRST_SIGNUP_ADMIN) ?? false,
    resetPasswordTokenSeconds: 30 * 60,
    ...(({ sessionIdleSeconds, sessionMaxAgeSeconds }) => ({ sessionIdleSeconds, sessionMaxAgeSeconds }))(resolveSessionLifetime(env)),
  };
}

/** Whether the browser first-admin claim (`POST /api/bootstrap/claim`) is available. */
export function firstSignupAdminClaimAllowed(input: {
  deploymentMode: Config["deploymentMode"];
  deploymentExposure: Config["deploymentExposure"] | undefined;
  allowFirstSignupAdmin: boolean;
}): boolean {
  if (input.deploymentMode !== "authenticated") return false;
  return input.deploymentExposure === "private" || input.allowFirstSignupAdmin;
}
