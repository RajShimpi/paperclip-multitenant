import { z } from "zod";

/** Security audit actions recorded in `audit_logs`. Domain activity stays in `activity_log`. */
export const AUDIT_ACTIONS = [
  "auth.sign_up",
  "auth.sign_in",
  "auth.sign_in_failed",
  "auth.lockout",
  "auth.sign_out",
  "auth.sessions_revoked",
  "auth.password_reset_requested",
  "auth.password_reset",
  "auth.password_changed",
  "auth.email_verified",
  "auth.two_factor_enabled",
  "auth.two_factor_disabled",
  "auth.two_factor_failed",
  "instance_admin.granted",
  "instance_admin.revoked",
  "member.added",
  "member.role_changed",
  "member.permissions_changed",
  "member.suspended",
  "member.removed",
  "project_member.added",
  "project_member.role_changed",
  "project_member.removed",
  "invite.created",
  "invite.resent",
  "invite.revoked",
  "invite.accepted",
  "invite.rejected",
  "credential.added",
  "credential.removed",
  "credential.invalid",
  "integration.connected",
  "integration.updated",
  "integration.disconnected",
  "integration.webhook_rejected",
  "integration.tested",
  "integration.permission_changed",
  "integration.dead_letter_retried",
  "integration.dead_letter_discarded",
  "integration.reply_sent",
  "agent.started",
  "agent.stopped",
  "agent.paused",
  "agent.resumed",
  "agent.acting_user_changed",
  "agent.personal_created",
  "access.denied",
] as const;
export type AuditAction = (typeof AUDIT_ACTIONS)[number];

export const AUDIT_ACTOR_TYPES = ["user", "agent", "system", "anonymous"] as const;
export type AuditActorType = (typeof AUDIT_ACTOR_TYPES)[number];

export const AUDIT_OUTCOMES = ["success", "denied", "failure"] as const;
export type AuditOutcome = (typeof AUDIT_OUTCOMES)[number];

export type AuditLogEntry = {
  id: string;
  companyId: string | null;
  actorType: AuditActorType;
  actorUserId: string | null;
  actorAgentId: string | null;
  action: string;
  resourceType: string | null;
  resourceId: string | null;
  outcome: AuditOutcome;
  ip: string | null;
  userAgent: string | null;
  details: Record<string, unknown> | null;
  createdAt: string;
};

export const AUDIT_LOG_PAGE_MAX = 200;

export const auditLogListQuerySchema = z.object({
  /** Exact action, or a prefix ending in "." (e.g. "auth."). */
  action: z.string().trim().min(1).max(80).regex(/^[a-z_.]+$/).optional(),
  actorUserId: z.string().trim().min(1).max(200).optional(),
  outcome: z.enum(AUDIT_OUTCOMES).optional(),
  resourceType: z.string().trim().min(1).max(80).regex(/^[a-z_]+$/).optional(),
  resourceId: z.string().trim().min(1).max(200).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  /** Keyset cursor: the `createdAt|id` of the last row of the previous page. */
  before: z.string().trim().max(120).optional(),
  limit: z.coerce.number().int().min(1).max(AUDIT_LOG_PAGE_MAX).default(50),
}).strict();
export type AuditLogListQuery = z.infer<typeof auditLogListQuerySchema>;
