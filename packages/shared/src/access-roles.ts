import type { PermissionKey } from "./constants.js";

/**
 * Role → permission matrix for organization (company) roles and project roles.
 *
 * The database is the source of truth at runtime: migration 0512 seeds
 * `access_roles`, `access_permissions` and `access_role_permissions` from these
 * values, and the server reads the tables. These constants exist so that the seed,
 * the server fallback and the tests agree. `access-roles.test.ts` and the
 * DB-backed seed test fail when they drift apart.
 *
 * Grant modes:
 * - `materialized`: the role default is written as a `principal_permission_grants`
 *   row when the member joins, as before, so an admin can still revoke the key
 *   for one person.
 * - `role_live`: the key is evaluated live from the role matrix on every check.
 *   The new governance keys use this, so existing members get them without a
 *   backfill.
 */

export const ACCESS_ROLE_SCOPES = ["org", "project"] as const;
export type AccessRoleScope = (typeof ACCESS_ROLE_SCOPES)[number];

export const ACCESS_PERMISSION_GRANT_MODES = ["materialized", "role_live"] as const;
export type AccessPermissionGrantMode = (typeof ACCESS_PERMISSION_GRANT_MODES)[number];

/**
 * Organization roles. `manager`, `project_member` (labelled "Member") and `viewer` only see
 * projects they are assigned to. `project_member` is a distinct key because the stored
 * value `member` already means `operator` (legacy alias, still written by Cloud sync).
 */
export const ORG_ACCESS_ROLE_KEYS = ["owner", "admin", "operator", "manager", "project_member", "viewer"] as const;
export type OrgAccessRoleKey = (typeof ORG_ACCESS_ROLE_KEYS)[number];

export const PROJECT_ACCESS_ROLE_KEYS = ["project_admin", "developer", "viewer"] as const;
export type ProjectAccessRoleKey = (typeof PROJECT_ACCESS_ROLE_KEYS)[number];

export const PROJECT_PERMISSION_KEYS = [
  "project:read",
  "project:update",
  "project:members_manage",
  "project:invite",
  "project:issues_read",
  "project:issues_write",
  "project:issues_checkout",
  "project:agents_read",
  "project:agents_invoke",
  "project:runs_read",
  "project:costs_read",
  "project:integrations_use",
  "project:gitlab_link_repo",
] as const;
export type ProjectPermissionKey = (typeof PROJECT_PERMISSION_KEYS)[number];

export const ROLE_LIVE_PERMISSION_KEYS = [
  "org:settings_manage",
  "users:list",
  "projects:create",
  "projects:read_all",
  "budgets:manage",
  "costs:view_all",
  "audit:view",
  "integrations:manage",
] as const satisfies readonly PermissionKey[];
export type RoleLivePermissionKey = (typeof ROLE_LIVE_PERMISSION_KEYS)[number];

const ROLE_LIVE_SET = new Set<string>(ROLE_LIVE_PERMISSION_KEYS);
export function isRoleLivePermissionKey(key: string): key is RoleLivePermissionKey {
  return ROLE_LIVE_SET.has(key);
}

/** Org roles that see only the projects they are explicitly assigned to. */
export const PROJECT_SCOPED_ORG_ROLES = ["manager", "project_member", "viewer"] as const satisfies readonly OrgAccessRoleKey[];
export function isProjectScopedOrgRole(role: string | null | undefined): boolean {
  return role === "manager" || role === "project_member" || role === "viewer";
}

type OrgRoleDefinition = {
  label: string;
  /** Highest project role this org role can hold on an assigned project; null = implicit project_admin everywhere. */
  projectCeiling: ProjectAccessRoleKey | null;
  permissions: readonly PermissionKey[];
};

const OWNER_ADMIN_SHARED: readonly PermissionKey[] = [
  "agents:create",
  "agents:configure",
  "skills:create",
  "environments:manage",
  "users:invite",
  "tasks:assign",
  "joins:approve",
  "tools:manage_connections",
  "tools:manage_runtime",
  "tools:use",
  "tools:admin",
  "commentary:view",
  ...ROLE_LIVE_PERMISSION_KEYS,
];

export const DEFAULT_ORG_ROLE_MATRIX: Record<OrgAccessRoleKey, OrgRoleDefinition> = {
  owner: {
    label: "Owner",
    projectCeiling: null,
    // Same order as the pre-matrix grant list, which tests and invite payloads compare.
    permissions: [
      "agents:create",
      "agents:configure",
      "skills:create",
      "environments:manage",
      "users:invite",
      "users:manage_permissions",
      "tasks:assign",
      "joins:approve",
      "tools:manage_connections",
      "tools:manage_runtime",
      "tools:use",
      "tools:admin",
      "commentary:view",
      ...ROLE_LIVE_PERMISSION_KEYS,
    ],
  },
  admin: {
    label: "Admin",
    projectCeiling: null,
    permissions: OWNER_ADMIN_SHARED,
  },
  operator: {
    label: "Operator",
    projectCeiling: null,
    permissions: [
      "agents:create",
      "agents:configure",
      "skills:create",
      "environments:manage",
      "users:invite",
      "tasks:assign",
      "tools:manage_connections",
      "tools:manage_profiles",
      "tools:manage_runtime",
      "tools:use",
      "tools:admin",
      "tools:view_audit",
      "audit:view_agent_actions",
      "commentary:view",
      "users:list",
      "projects:create",
      "projects:read_all",
    ],
  },
  manager: {
    label: "Manager",
    projectCeiling: "project_admin",
    permissions: ["tasks:assign", "tools:use", "commentary:view"],
  },
  project_member: {
    label: "Member",
    projectCeiling: "developer",
    permissions: ["tasks:assign", "tools:use", "commentary:view"],
  },
  viewer: {
    label: "Viewer",
    projectCeiling: "viewer",
    permissions: ["commentary:view"],
  },
};

export const DEFAULT_PROJECT_ROLE_MATRIX: Record<ProjectAccessRoleKey, { label: string; permissions: readonly ProjectPermissionKey[] }> = {
  project_admin: {
    label: "Project admin",
    permissions: PROJECT_PERMISSION_KEYS,
  },
  developer: {
    label: "Developer",
    permissions: [
      "project:read",
      "project:issues_read",
      "project:issues_write",
      "project:issues_checkout",
      "project:agents_read",
      "project:agents_invoke",
      "project:runs_read",
      "project:costs_read",
      "project:integrations_use",
    ],
  },
  viewer: {
    label: "Viewer",
    permissions: ["project:read", "project:issues_read", "project:agents_read", "project:runs_read"],
  },
};

const PROJECT_ROLE_RANK: Record<ProjectAccessRoleKey, number> = { viewer: 0, developer: 1, project_admin: 2 };

/** The project role an org role actually holds on an assigned project, after its ceiling. */
export function effectiveProjectRole(
  orgRole: OrgAccessRoleKey,
  assignedProjectRole: ProjectAccessRoleKey | null | undefined,
): ProjectAccessRoleKey {
  const ceiling = DEFAULT_ORG_ROLE_MATRIX[orgRole].projectCeiling;
  if (ceiling === null) return "project_admin";
  if (orgRole === "manager") return "project_admin";
  const assigned = assignedProjectRole ?? "developer";
  return PROJECT_ROLE_RANK[assigned] <= PROJECT_ROLE_RANK[ceiling] ? assigned : ceiling;
}
