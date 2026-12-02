import { Router } from "express";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@paperclipai/db";
import { agents, companyMemberships } from "@paperclipai/db";
import { conflict, forbidden, notFound, unprocessable } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { logActivity } from "../services/activity-log.js";
import { recordRequestAuditEvent } from "../services/audit-logs.js";
import { authorizationService } from "../services/authorization.js";
import { agentDefaultActingUserId } from "../services/heartbeat/acting-user-access.js";
import { assertBoard, hasCompanyAccess } from "./authz.js";

/**
 * The person an agent acts for (docs/MULTITENANT_PLAN.md §6). Runs use the task's
 * responsible person first, then this person (default: whoever created the agent). It
 * decides whose credentials, such as their GitLab token, the agent may use.
 *
 * - GET  /agents/:id/acting-user: anyone who can see the agent.
 * - PUT  /agents/:id/acting-user { userId | null }: anyone who may configure the agent
 *   may make it act for themselves. Choosing someone else, or clearing it, needs
 *   `org:settings_manage` (owners and admins), because it lends that person's access.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const setActingUserSchema = z.object({ userId: z.string().trim().min(1).max(200).nullable() }).strict();

export function agentActingUserRoutes(db: Db) {
  const router = Router();

  async function loadAgent(id: string) {
    if (!UUID_RE.test(id)) return null;
    return db.select({ id: agents.id, companyId: agents.companyId, actingUserId: agents.actingUserId, createdByUserId: agents.createdByUserId,
      personalOwnerUserId: agents.personalOwnerUserId })
      .from(agents).where(eq(agents.id, id)).then((rows) => rows[0] ?? null);
  }

  router.get("/agents/:id/acting-user", async (req, res) => {
    const agent = await loadAgent(String(req.params.id));
    if (!agent || !hasCompanyAccess(req, agent.companyId)) throw notFound("Agent not found");
    const decision = await authorizationService(db).can(req.actor, "agent:read", { type: "agent", companyId: agent.companyId, agentId: agent.id });
    if (!decision.allowed) throw notFound("Agent not found");
    res.json({ actingUserId: agent.actingUserId, effectiveActingUserId: agentDefaultActingUserId(agent) });
  });

  router.put("/agents/:id/acting-user", validate(setActingUserSchema), async (req, res) => {
    assertBoard(req);
    const agent = await loadAgent(String(req.params.id));
    if (!agent || !hasCompanyAccess(req, agent.companyId)) throw notFound("Agent not found");
    const authz = authorizationService(db);
    if (agent.personalOwnerUserId) {
      const read = await authz.can(req.actor, "agent:read", { type: "agent", companyId: agent.companyId, agentId: agent.id });
      if (!read.allowed) throw notFound("Agent not found");
      throw conflict("A personal agent always acts for the person who owns it");
    }
    const configure = await authz.can(req.actor, "agent_config:update", { type: "agent", companyId: agent.companyId, agentId: agent.id });
    if (!configure.allowed) {
      if (configure.hide) throw notFound("Agent not found");
      throw forbidden("You cannot configure this agent");
    }
    const userId = req.body.userId as string | null;
    const self = req.actor.type === "board" && req.actor.source !== "local_implicit" && userId !== null && userId === req.actor.userId;
    if (!self) {
      const settings = await authz.can(req.actor, "org:settings_manage", { type: "company", companyId: agent.companyId });
      if (!settings.allowed) throw forbidden("Only company owners and admins can make an agent act for someone else");
    }
    if (userId) {
      const [membership] = await db.select({ status: companyMemberships.status }).from(companyMemberships).where(and(
        eq(companyMemberships.companyId, agent.companyId),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, userId),
      ));
      if (membership?.status !== "active") throw unprocessable("The agent can only act for an active member of this company");
    }
    await db.update(agents).set({ actingUserId: userId, updatedAt: new Date() }).where(eq(agents.id, agent.id));
    await logActivity(db, {
      companyId: agent.companyId,
      actorType: "user",
      actorId: req.actor.userId ?? "board",
      action: "agent.acting_user_changed",
      entityType: "agent",
      entityId: agent.id,
      agentId: agent.id,
      details: { from: agent.actingUserId, to: userId },
    });
    await recordRequestAuditEvent(db, req, {
      companyId: agent.companyId,
      action: "agent.acting_user_changed",
      resourceType: "agent",
      resourceId: agent.id,
      details: { from: agent.actingUserId, to: userId },
    });
    res.json({ actingUserId: userId, effectiveActingUserId: agentDefaultActingUserId({ actingUserId: userId, createdByUserId: agent.createdByUserId }) });
  });

  return router;
}
