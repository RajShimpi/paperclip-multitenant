import type { Router } from "express";
import { agents, projectAccessMembers, projects, type Db } from "@paperclipai/db";
import { and, eq, isNull } from "drizzle-orm";
import { authorizationService } from "../services/authorization.js";
import { addAgentProjectAccessSchema } from "@paperclipai/shared";
import { notFound } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { addAgentProjectAccess, readAgentProjectAccess } from "../services/agent-project-access.js";
import { assertBoard, assertCompanyAccess, hasCompanyAccess } from "./authz.js";

export function registerAgentProjectAccessRoutes(router: Router, db: Db) {
  /**
   * Which projects each agent is a member of (Project → Members), for the agents list. Only
   * agents and projects the person may see are included.
   */
  router.get("/companies/:companyId/agent-projects", async (req, res) => {
    assertBoard(req);
    const companyId = req.params.companyId as string;
    if (!hasCompanyAccess(req, companyId)) throw notFound("Company not found");
    assertCompanyAccess(req, companyId);
    const rows = await db.select({ agentId: projectAccessMembers.subjectId, projectId: projects.id, name: projects.name })
      .from(projectAccessMembers)
      .innerJoin(projects, and(eq(projects.id, projectAccessMembers.projectId), eq(projects.companyId, companyId)))
      .where(and(eq(projectAccessMembers.companyId, companyId), eq(projectAccessMembers.subjectType, "agent"), isNull(projects.archivedAt)))
      .orderBy(projects.name);
    const authz = authorizationService(db);
    const projectVisible = new Map<string, boolean>();
    for (const projectId of new Set(rows.map((row) => row.projectId))) {
      projectVisible.set(projectId, (await authz.can(req.actor, "project:read", { type: "project", companyId, projectId })).allowed);
    }
    const agentVisible = new Map<string, boolean>();
    for (const agentId of new Set(rows.map((row) => row.agentId))) {
      agentVisible.set(agentId, (await authz.can(req.actor, "agent:read", { type: "agent", companyId, agentId })).allowed);
    }
    const byAgent: Record<string, Array<{ id: string; name: string }>> = {};
    for (const row of rows) {
      if (!projectVisible.get(row.projectId) || !agentVisible.get(row.agentId)) continue;
      (byAgent[row.agentId] ??= []).push({ id: row.projectId, name: row.name });
    }
    res.setHeader("Cache-Control", "no-store");
    res.json({ agents: byAgent });
  });

  router.get("/agents/:id/project-access", async (req, res) => {
    assertBoard(req);
    const [agent] = await db.select({ id: agents.id, companyId: agents.companyId }).from(agents).where(eq(agents.id, req.params.id as string));
    if (!agent || !hasCompanyAccess(req, agent.companyId)) throw notFound("Agent not found");
    assertCompanyAccess(req, agent.companyId);
    res.json(await readAgentProjectAccess(db, req.actor, agent.companyId, agent.id));
  });
  router.post("/agents/:id/project-access", validate(addAgentProjectAccessSchema), async (req, res) => {
    assertBoard(req);
    const [agent] = await db.select({ id: agents.id, companyId: agents.companyId }).from(agents).where(eq(agents.id, req.params.id as string));
    if (!agent || !hasCompanyAccess(req, agent.companyId)) throw notFound("Agent not found");
    assertCompanyAccess(req, agent.companyId);
    res.json(await addAgentProjectAccess(db, req.actor, agent.companyId, agent.id, req.body.projectIds));
  });
}
