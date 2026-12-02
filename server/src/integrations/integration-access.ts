import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { integrationPermissions } from "@paperclipai/db";
import { isProjectScopedOrgRole } from "@paperclipai/shared";
import { authorizationService } from "../services/authorization.js";
import { userHasProjectPermission } from "../services/project-roles.js";
import type { IntegrationRow } from "./integration-store.js";

/**
 * Who may see, use and manage an integration (docs/MULTITENANT_PLAN.md §7).
 *
 * - Manage (create, change, delete, test, permissions, dead letters): company
 *   `integrations:manage` (owners and admins), or an explicit `can_manage` grant to that
 *   person on that integration.
 * - Use (an agent or person acting through the connection): managers; an explicit
 *   `can_use` grant to the user or agent; or, for a project-scoped integration, a person
 *   whose project role there includes `project:integrations_use`.
 * - See (list, read without secrets): anyone who may use it. Everyone else gets a 404.
 *
 * Grants only ever add to what company membership allows; a grant to someone who has
 * left the company does nothing, because every route first checks company access.
 */

type Actor = Express.Request["actor"];

function actorUserId(actor: Actor): string | null {
  return actor.type === "board" ? actor.userId ?? null : null;
}

function membershipRole(actor: Actor, companyId: string): string | null {
  if (actor.type !== "board") return null;
  return actor.memberships?.find((membership) => membership.companyId === companyId)?.membershipRole ?? null;
}

export async function canManageIntegrationsInCompany(db: Db, actor: Actor, companyId: string): Promise<boolean> {
  return (await authorizationService(db).can(actor, "integrations:manage", { type: "company", companyId })).allowed;
}

async function grantsFor(db: Db, row: IntegrationRow, subjects: Array<{ type: "user" | "agent"; id: string }>) {
  if (subjects.length === 0) return [];
  return db.select({ subjectType: integrationPermissions.subjectType, canUse: integrationPermissions.canUse, canManage: integrationPermissions.canManage })
    .from(integrationPermissions)
    .where(and(
      eq(integrationPermissions.integrationId, row.id),
      eq(integrationPermissions.companyId, row.companyId),
      inArray(integrationPermissions.subjectId, subjects.map((subject) => subject.id)),
    ))
    .then((rows) => rows.filter((grant) => subjects.some((subject) => subject.type === grant.subjectType)));
}

export async function canManageIntegration(db: Db, actor: Actor, row: IntegrationRow): Promise<boolean> {
  if (await canManageIntegrationsInCompany(db, actor, row.companyId)) return true;
  const userId = actorUserId(actor);
  if (!userId) return false;
  return (await grantsFor(db, row, [{ type: "user", id: userId }])).some((grant) => grant.canManage);
}

export async function canUseIntegration(db: Db, actor: Actor, row: IntegrationRow): Promise<boolean> {
  if (await canManageIntegration(db, actor, row)) return true;
  const userId = actorUserId(actor);
  const agentId = actor.type === "agent" ? actor.agentId ?? null : null;
  const subjects = [
    ...(userId ? [{ type: "user" as const, id: userId }] : []),
    ...(agentId ? [{ type: "agent" as const, id: agentId }] : []),
  ];
  // The agent an integration hands its tasks to may use it.
  if (agentId && row.config.agentId === agentId) return true;
  if ((await grantsFor(db, row, subjects)).some((grant) => grant.canUse)) return true;
  if (userId && row.projectId) {
    return userHasProjectPermission(db, { companyId: row.companyId, projectId: row.projectId, userId }, "project:integrations_use");
  }
  return false;
}

/** People with a project-scoped company role only ever see project-scoped integrations they may use. */
export function actorIsProjectScoped(actor: Actor, companyId: string): boolean {
  return isProjectScopedOrgRole(membershipRole(actor, companyId));
}
