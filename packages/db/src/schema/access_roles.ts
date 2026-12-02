import { sql } from "drizzle-orm";
import { boolean, check, index, pgTable, primaryKey, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";

/**
 * Role definitions stored as data. `company_id IS NULL` rows are the system roles
 * seeded by migration 0512 from `DEFAULT_ORG_ROLE_MATRIX` / `DEFAULT_PROJECT_ROLE_MATRIX`
 * in `@paperclipai/shared`. A company can later clone them into custom roles, which
 * carry its `company_id`. System rows are an instance-wide exception listed in
 * `rules/company-scope-exceptions.mdc`.
 */
export const accessRoles = pgTable(
  "access_roles",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").references(() => companies.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    scope: text("scope").notNull(),
    label: text("label").notNull(),
    isSystem: boolean("is_system").notNull().default(false),
    /** For org roles: the highest project role an assigned member can hold. NULL = implicit project_admin on every project. */
    projectCeiling: text("project_ceiling"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    scopeCheck: check("access_roles_scope_check", sql`${table.scope} in ('org', 'project')`),
    systemKeyUq: uniqueIndex("access_roles_system_key_uq")
      .on(table.scope, table.key)
      .where(sql`${table.companyId} is null`),
    companyKeyUq: uniqueIndex("access_roles_company_key_uq")
      .on(table.companyId, table.scope, table.key)
      .where(sql`${table.companyId} is not null`),
  }),
);

/** Catalog of permission keys. Instance-wide: it names capabilities and grants nothing by itself. */
export const accessPermissions = pgTable(
  "access_permissions",
  {
    key: text("key").primaryKey(),
    scope: text("scope").notNull(),
    grantMode: text("grant_mode").notNull().default("materialized"),
    description: text("description"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    scopeCheck: check("access_permissions_scope_check", sql`${table.scope} in ('org', 'project')`),
    grantModeCheck: check(
      "access_permissions_grant_mode_check",
      sql`${table.grantMode} in ('materialized', 'role_live')`,
    ),
  }),
);

export const accessRolePermissions = pgTable(
  "access_role_permissions",
  {
    roleId: uuid("role_id").notNull().references(() => accessRoles.id, { onDelete: "cascade" }),
    permissionKey: text("permission_key").notNull().references(() => accessPermissions.key, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.roleId, table.permissionKey] }),
    permissionIdx: index("access_role_permissions_permission_idx").on(table.permissionKey),
  }),
);
