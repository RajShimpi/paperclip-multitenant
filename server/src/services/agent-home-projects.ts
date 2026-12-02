import { and, eq } from "drizzle-orm";
import { projectAccessMembers, type Db } from "@paperclipai/db";

/**
 * Which home a run uses (docs/MULTITENANT_PLAN.md, Phase 9 decision 2):
 * - a task with no project, or an agent assigned to no project (a company-wide tool): the
 *   shared home;
 * - an agent whose only assigned project is the task's project: the shared home, so a
 *   single-project agent keeps its existing memory;
 * - otherwise (the agent works in several projects, or outside its own): the project's home,
 *   so memory written in one project is never read in another.
 */
export async function resolveAgentHomeProjectId(
  db: Pick<Db, "select">,
  input: { companyId: string; agentId: string; projectId: string | null | undefined },
): Promise<string | null> {
  if (!input.projectId) return null;
  const assigned = await db.select({ projectId: projectAccessMembers.projectId }).from(projectAccessMembers).where(and(
    eq(projectAccessMembers.companyId, input.companyId),
    eq(projectAccessMembers.subjectType, "agent"),
    eq(projectAccessMembers.subjectId, input.agentId),
  ));
  const projects = new Set(assigned.map((row) => row.projectId));
  if (projects.size === 0) return null;
  if (projects.size === 1 && projects.has(input.projectId)) return null;
  return input.projectId;
}
