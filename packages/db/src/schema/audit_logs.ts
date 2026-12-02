import { sql } from "drizzle-orm";
import { check, index, jsonb, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";

/**
 * Security audit trail: logins, lockouts, 2FA, role and membership changes,
 * invites, credential add/remove, integration changes, and agent start/stop.
 * Domain activity stays in `activity_log`.
 *
 * `company_id` is NULL only for instance-level account events (sign-in,
 * sign-out, password reset, 2FA). Those rows are an exception listed in
 * `rules/company-scope-exceptions.mdc`, and only instance admins can read them.
 * `details` is redacted before insert. Row-level security applies to the
 * `paperclip_tenant` role (migration 0515).
 */
export const auditLogs = pgTable(
  "audit_logs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").references(() => companies.id, { onDelete: "cascade" }),
    actorType: text("actor_type").notNull(),
    actorUserId: text("actor_user_id"),
    actorAgentId: uuid("actor_agent_id"),
    action: text("action").notNull(),
    resourceType: text("resource_type"),
    resourceId: text("resource_id"),
    outcome: text("outcome").notNull().default("success"),
    ip: text("ip"),
    userAgent: text("user_agent"),
    details: jsonb("details").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    actorTypeCheck: check("audit_logs_actor_type_check", sql`${table.actorType} in ('user', 'agent', 'system', 'anonymous')`),
    outcomeCheck: check("audit_logs_outcome_check", sql`${table.outcome} in ('success', 'denied', 'failure')`),
    companyCreatedIdx: index("audit_logs_company_created_idx").on(table.companyId, table.createdAt.desc()),
    companyActionIdx: index("audit_logs_company_action_idx").on(table.companyId, table.action, table.createdAt.desc()),
    actorUserIdx: index("audit_logs_actor_user_idx").on(table.actorUserId, table.createdAt.desc()),
  }),
);
