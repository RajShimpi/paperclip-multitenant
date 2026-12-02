import { sql } from "drizzle-orm";
import { check, index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { projects } from "./projects.js";

/**
 * Authorization membership for projects; unrelated to sidebar project_memberships.
 * For private projects it decides who may see the project at all. For people whose
 * company role is project-scoped (manager, member, viewer) it decides which
 * projects they see, whether a project is open or private. `role` is their
 * project role.
 */
export const projectAccessMembers = pgTable(
  "project_access_members",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    projectId: uuid("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    subjectType: text("subject_type").notNull(),
    subjectId: text("subject_id").notNull(),
    /** project_admin | developer | viewer. NULL is treated as developer (pre-0514 rows). */
    role: text("role"),
    /**
     * manual: added in Paperclip. gitlab: added by GitLab access sync, and removed by it when
     * the person loses GitLab access (docs/integrations/gitlab.md, "Access from GitLab").
     */
    source: text("source").notNull().default("manual"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    subjectTypeCheck: check(
      "project_access_members_subject_type_check",
      sql`${table.subjectType} in ('user', 'agent')`,
    ),
    sourceCheck: check("project_access_members_source_check", sql`${table.source} in ('manual', 'gitlab')`),
    roleCheck: check(
      "project_access_members_role_check",
      sql`${table.role} is null or ${table.role} in ('project_admin', 'developer', 'viewer')`,
    ),
    projectSubjectUq: uniqueIndex("project_access_members_project_subject_uq").on(
      table.projectId,
      table.subjectType,
      table.subjectId,
    ),
    subjectLookupIdx: index("project_access_members_subject_lookup_idx").on(
      table.companyId,
      table.subjectType,
      table.subjectId,
      table.projectId,
    ),
  }),
);
