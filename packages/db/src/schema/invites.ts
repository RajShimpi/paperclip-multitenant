import { sql } from "drizzle-orm";
import { pgTable, uuid, text, timestamp, jsonb, index, integer, uniqueIndex, check } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { projects } from "./projects.js";

export const invites = pgTable(
  "invites",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").references(() => companies.id),
    inviteType: text("invite_type").notNull().default("company_join"),
    tokenHash: text("token_hash").notNull(),
    allowedJoinTypes: text("allowed_join_types").notNull().default("both"),
    defaultsPayload: jsonb("defaults_payload").$type<Record<string, unknown> | null>(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    invitedByUserId: text("invited_by_user_id"),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    /** Lower-cased address the invite is bound to. NULL = a link invite anyone holding the token can use. */
    email: text("email"),
    lastSentAt: timestamp("last_sent_at", { withTimezone: true }),
    sendCount: integer("send_count").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    tokenHashUniqueIdx: uniqueIndex("invites_token_hash_unique_idx").on(table.tokenHash),
    companyInviteStateIdx: index("invites_company_invite_state_idx").on(
      table.companyId,
      table.inviteType,
      table.revokedAt,
      table.expiresAt,
    ),
  }),
);

/** Projects (and project roles) an invite grants once accepted. */
export const inviteProjectAssignments = pgTable(
  "invite_project_assignments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    inviteId: uuid("invite_id").notNull().references(() => invites.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    projectRole: text("project_role").notNull().default("developer"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    projectRoleCheck: check(
      "invite_project_assignments_role_check",
      sql`${table.projectRole} in ('project_admin', 'developer', 'viewer')`,
    ),
    inviteProjectUq: uniqueIndex("invite_project_assignments_invite_project_uq").on(table.inviteId, table.projectId),
    companyProjectIdx: index("invite_project_assignments_company_project_idx").on(table.companyId, table.projectId),
  }),
);
