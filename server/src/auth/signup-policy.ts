import { createHash } from "node:crypto";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { instanceUserRoles, invites } from "@paperclipai/db";
import type { SignupMode } from "./auth-security-config.js";

/**
 * Who may create an account (better-auth `POST /sign-up/email`).
 *
 * - `open`: anyone.
 * - `disabled`: nobody (better-auth's `disableSignUp` also blocks it).
 * - `invite_only`: an open invite is required. The person signs up from an invite
 *   link, and the UI sends its token in the `x-paperclip-invite-token` header.
 *   There is one exception: while the instance has no admin yet and the browser
 *   first-admin claim is allowed, the first person may sign up and claim it.
 *
 * The decision never says whether an email address already has an account.
 */

export const INVITE_TOKEN_HEADER = "x-paperclip-invite-token";

export type SignupDecision =
  | { allowed: true; reason: "open" | "bootstrap_pending" | "invite" }
  | { allowed: false; reason: "disabled" | "invite_required" | "invite_invalid" };

function hashInviteToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export async function decideSignup(
  db: Db,
  input: {
    mode: SignupMode;
    inviteToken: string | null | undefined;
    /** The address being signed up; an email-bound invite admits only that address. */
    email?: string | null;
    firstAdminClaimAllowed: boolean;
    now?: Date;
  },
): Promise<SignupDecision> {
  if (input.mode === "disabled") return { allowed: false, reason: "disabled" };
  if (input.mode === "open") return { allowed: true, reason: "open" };

  const token = input.inviteToken?.trim();
  if (token) {
    const now = input.now ?? new Date();
    const invite = await db
      .select({ id: invites.id, email: invites.email })
      .from(invites)
      .where(and(
        eq(invites.tokenHash, hashInviteToken(token)),
        isNull(invites.revokedAt),
        isNull(invites.acceptedAt),
        gt(invites.expiresAt, now),
      ))
      .then((rows) => rows[0] ?? null);
    if (!invite) return { allowed: false, reason: "invite_invalid" };
    if (invite.email && invite.email !== (input.email ?? "").trim().toLowerCase()) {
      return { allowed: false, reason: "invite_invalid" };
    }
    return { allowed: true, reason: "invite" };
  }

  if (input.firstAdminClaimAllowed) {
    const [row] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(instanceUserRoles)
      .where(eq(instanceUserRoles.role, "instance_admin"));
    if ((row?.count ?? 0) === 0) return { allowed: true, reason: "bootstrap_pending" };
  }
  return { allowed: false, reason: "invite_required" };
}
