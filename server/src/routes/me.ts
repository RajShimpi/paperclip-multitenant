import { Router } from "express";
import { and, eq, isNull } from "drizzle-orm";
import { withTenantContext, type Db } from "@paperclipai/db";
import { gitlabInstances, notifications, userGitlabCredentials } from "@paperclipai/db";
import { isProjectScopedOrgRole, type PermissionKey } from "@paperclipai/shared";
import { notFound } from "../errors.js";
import { authorizationService } from "../services/authorization.js";
import { normalizeHumanRole } from "../services/company-member-roles.js";
import { gitlabProjectIdsForUser } from "../services/gitlab/gitlab-credentials.js";
import { listUserNotifications, markNotificationsRead } from "../services/notifications.js";
import { assertCompanyAccess, hasCompanyAccess } from "./authz.js";

/**
 * What the signed-in person can do in a company, and their own notices.
 *
 * `GET /companies/:companyId/me/capabilities` drives navigation: the UI shows only what
 * these flags allow. It is a convenience. Every route still enforces its own access.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CAPABILITY_KEYS = {
  manageMembers: "users:manage_permissions",
  invite: "users:invite",
  listUsers: "users:list",
  createProjects: "projects:create",
  manageIntegrations: "integrations:manage",
  viewAudit: "audit:view",
  manageBudgets: "budgets:manage",
  viewAllCosts: "costs:view_all",
  orgSettings: "org:settings_manage",
  createAgents: "agents:create",
} as const satisfies Record<string, PermissionKey>;

export function meRoutes(db: Db) {
  const router = Router();

  function companyIdOf(raw: unknown) {
    const companyId = String(raw);
    if (!UUID_RE.test(companyId)) throw notFound("Company not found");
    return companyId;
  }

  router.get("/companies/:companyId/me/capabilities", async (req, res) => {
    const companyId = companyIdOf(req.params.companyId);
    assertCompanyAccess(req, companyId);
    const authz = authorizationService(db);
    const entries = await Promise.all(Object.entries(CAPABILITY_KEYS).map(async ([name, key]) => {
      const decision = await authz.can(req.actor, key, { type: "company", companyId });
      return [name, decision.allowed] as const;
    }));
    const membershipRole = req.actor.type === "board"
      ? req.actor.memberships?.find((membership) => membership.companyId === companyId)?.membershipRole ?? null
      : null;
    const role = req.actor.source === "local_implicit" || req.actor.isInstanceAdmin ? "owner" : normalizeHumanRole(membershipRole, "operator");
    const userId = req.actor.type === "board" ? req.actor.userId ?? null : null;

    let gitlab = { connectRequired: false, needsReconnect: false };
    if (userId) {
      const instances = await db.select({ id: gitlabInstances.id }).from(gitlabInstances)
        .where(and(eq(gitlabInstances.companyId, companyId), eq(gitlabInstances.status, "active")));
      for (const instance of instances) {
        const [credential] = await db.select({ status: userGitlabCredentials.status }).from(userGitlabCredentials)
          .where(and(eq(userGitlabCredentials.gitlabInstanceId, instance.id), eq(userGitlabCredentials.userId, userId)));
        if (credential && credential.status !== "active") gitlab = { ...gitlab, needsReconnect: true };
        if (!credential && (await gitlabProjectIdsForUser(db, { companyId, instanceId: instance.id, userId })).length > 0) {
          gitlab = { ...gitlab, connectRequired: true };
        }
      }
    }
    const [unread] = userId
      ? await db.select({ id: notifications.id }).from(notifications)
        .where(and(eq(notifications.companyId, companyId), eq(notifications.userId, userId), isNull(notifications.readAt))).limit(1)
      : [];
    res.set("Cache-Control", "no-store");
    res.json({
      role,
      projectScoped: req.actor.source !== "local_implicit" && !req.actor.isInstanceAdmin && isProjectScopedOrgRole(membershipRole),
      // Any non-viewer member may make a personal agent (POST /companies/:id/personal-agents).
      can: { ...Object.fromEntries(entries), createPersonalAgent: Boolean(userId) && req.actor.source !== "local_implicit" && membershipRole !== "viewer" },
      gitlab,
      hasUnreadNotifications: Boolean(unread),
    });
  });

  router.get("/companies/:companyId/me/notifications", async (req, res) => {
    const companyId = companyIdOf(req.params.companyId);
    assertCompanyAccess(req, companyId);
    if (req.actor.type !== "board" || !req.actor.userId) {
      res.json({ notifications: [], unreadCount: 0 });
      return;
    }
    res.set("Cache-Control", "no-store");
    const userId = req.actor.userId;
    // Database row-level security limits this read to the company as well (defense in depth).
    res.json(await withTenantContext(db, { companyId, userId }, (tx) => listUserNotifications(tx, { companyId, userId })));
  });

  router.post("/companies/:companyId/me/notifications/read", async (req, res) => {
    const companyId = companyIdOf(req.params.companyId);
    // Reading one's own notices is not a company write: viewers may mark them read too.
    if (!hasCompanyAccess(req, companyId) || req.actor.type !== "board" || !req.actor.userId) throw notFound("No notifications");
    const id = typeof req.body?.id === "string" && UUID_RE.test(req.body.id) ? req.body.id : undefined;
    res.json({ marked: await markNotificationsRead(db, { companyId, userId: req.actor.userId, id }) });
  });

  return router;
}
