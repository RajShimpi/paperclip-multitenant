import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, companyMemberships, projectAccessMembers } from "@paperclipai/db";
import { alias } from "drizzle-orm/pg-core";
import {
  PROJECT_ACCESS_ROLE_KEYS,
  isProjectScopedOrgRole,
  type ProjectAccessRoleKey,
  type ProjectPermissionKey,
} from "@paperclipai/shared";
import { getAccessRoleMatrix, projectRoleAllows } from "./access-role-matrix.js";
import { normalizeHumanRole } from "./company-member-roles.js";

/**
 * A person's effective role on one project:
 *
 * - Company roles owner, admin and operator act as `project_admin` on every project.
 * - Project-scoped company roles (manager, member, viewer) hold the role on their
 *   `project_access_members` row, capped by their company role's ceiling. A
 *   manager is always `project_admin` on assigned projects. Without a row they
 *   have no role there, and cannot see the project.
 *
 * Ceilings come from `access_roles.project_ceiling`, permissions from
 * `access_role_permissions`, both via the cached role matrix.
 */

type ProjectRoleDb = Pick<Db, "select">;

export type ProjectRoleResolution = {
  orgRole: string | null;
  projectScoped: boolean;
  /** null: no access to this project at all. */
  projectRole: ProjectAccessRoleKey | null;
};

const RANK: Record<ProjectAccessRoleKey, number> = { viewer: 0, developer: 1, project_admin: 2 };

function asProjectRole(value: string | null | undefined): ProjectAccessRoleKey | null {
  return (PROJECT_ACCESS_ROLE_KEYS as readonly string[]).includes(value ?? "") ? (value as ProjectAccessRoleKey) : null;
}

export async function resolveUserProjectRole(
  db: ProjectRoleDb,
  input: { companyId: string; projectId: string; userId: string },
): Promise<ProjectRoleResolution> {
  const [membership, assignment, matrix] = await Promise.all([
    db.select({ role: companyMemberships.membershipRole }).from(companyMemberships).where(and(
      eq(companyMemberships.companyId, input.companyId),
      eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.principalId, input.userId),
      eq(companyMemberships.status, "active"),
    )).limit(1).then((rows) => rows[0] ?? null),
    db.select({ role: projectAccessMembers.role }).from(projectAccessMembers).where(and(
      eq(projectAccessMembers.companyId, input.companyId),
      eq(projectAccessMembers.projectId, input.projectId),
      eq(projectAccessMembers.subjectType, "user"),
      eq(projectAccessMembers.subjectId, input.userId),
    )).limit(1).then((rows) => rows[0] ?? null),
    getAccessRoleMatrix(db),
  ]);
  if (!membership) return { orgRole: null, projectScoped: false, projectRole: null };
  const orgRole = normalizeHumanRole(membership.role, "operator");
  if (!isProjectScopedOrgRole(orgRole)) return { orgRole, projectScoped: false, projectRole: "project_admin" };
  if (!assignment) return { orgRole, projectScoped: true, projectRole: null };
  const ceiling = matrix.orgRoles.get(orgRole)?.projectCeiling ?? "viewer";
  if (orgRole === "manager") return { orgRole, projectScoped: true, projectRole: ceiling };
  const assigned = asProjectRole(assignment.role) ?? "developer";
  return { orgRole, projectScoped: true, projectRole: RANK[assigned] <= RANK[ceiling] ? assigned : ceiling };
}

export async function projectRolePermits(
  db: ProjectRoleDb,
  role: ProjectAccessRoleKey | null,
  permission: ProjectPermissionKey,
): Promise<boolean> {
  if (!role) return false;
  return projectRoleAllows(await getAccessRoleMatrix(db), role, permission);
}

export async function userHasProjectPermission(
  db: ProjectRoleDb,
  input: { companyId: string; projectId: string; userId: string },
  permission: ProjectPermissionKey,
): Promise<boolean> {
  const resolution = await resolveUserProjectRole(db, input);
  return projectRolePermits(db, resolution.projectRole, permission);
}

/**
 * What a person with a project-scoped company role may do with one agent:
 * - see it when it acts for them, they created it, or it works on a project of theirs;
 * - wake, configure or instruct it when it acts for them, or when it works on a project
 *   where their project role allows invoking agents (`project:agents_invoke`).
 * Agents assigned to no project are company-wide tools, visible only to company-wide roles.
 */
export async function projectScopedAgentAccess(
  db: ProjectRoleDb,
  input: { companyId: string; userId: string; agentId: string },
): Promise<{ visible: boolean; canInvoke: boolean }> {
  const [agentRow] = await db.select({ actingUserId: agents.actingUserId, createdByUserId: agents.createdByUserId })
    .from(agents).where(and(eq(agents.id, input.agentId), eq(agents.companyId, input.companyId)));
  if (!agentRow) return { visible: false, canInvoke: false };
  if ((agentRow.actingUserId || agentRow.createdByUserId) === input.userId) return { visible: true, canInvoke: true };
  const mine = alias(projectAccessMembers, "mine");
  const shared = await db
    .select({ projectId: projectAccessMembers.projectId, role: mine.role })
    .from(projectAccessMembers)
    .innerJoin(mine, and(
      eq(mine.projectId, projectAccessMembers.projectId),
      eq(mine.companyId, projectAccessMembers.companyId),
      eq(mine.subjectType, "user"),
      eq(mine.subjectId, input.userId),
    ))
    .where(and(
      eq(projectAccessMembers.companyId, input.companyId),
      eq(projectAccessMembers.subjectType, "agent"),
      eq(projectAccessMembers.subjectId, input.agentId),
    ));
  let canInvoke = false;
  for (const row of shared) {
    const resolution = await resolveUserProjectRole(db, { companyId: input.companyId, projectId: row.projectId, userId: input.userId });
    if (await projectRolePermits(db, resolution.projectRole, "project:agents_invoke")) {
      canInvoke = true;
      break;
    }
  }
  return { visible: shared.length > 0 || agentRow.createdByUserId === input.userId, canInvoke };
}
