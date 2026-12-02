/**
 * Phase 9 decisions 1 and 3 (2026-12-01):
 * 1. While a run prepares skills, project skill sources are limited to the run's project.
 * 3. An agent acting for nobody that is assigned to projects reads only those projects.
 */

import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  agents,
  companies,
  companySkillSources,
  createDb,
  issues,
  projectAccessMembers,
  projectSkillSources,
  projects,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { skillAccessService, withRunProjectSkillScope } from "../services/skill-access.js";
import { issueReadSqlCondition, projectReadSqlCondition, type AuthorizationActor } from "../services/authorization.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
type Db = ReturnType<typeof createDb>;

describeEmbeddedPostgres("agent project scope", { concurrent: false }, () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const companyId = randomUUID();
  const p1 = randomUUID();
  const p2 = randomUUID();
  const scopedAgent = randomUUID();
  const companyWideAgent = randomUUID();
  const sources = { companyWide: randomUUID(), p1: randomUUID(), p2: randomUUID() };
  const tasks = { p1: randomUUID(), p2: randomUUID(), loose: randomUUID(), assignedInP2: randomUUID() };

  const agentActor = (agentId: string, extra: Partial<AuthorizationActor> = {}): AuthorizationActor =>
    ({ type: "agent", agentId, companyId, source: "agent_jwt", ...extra }) as AuthorizationActor;

  beforeAll(async () => {
    process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce";
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-agent-scope-");
    db = createDb(tempDb.connectionString);
    await db.insert(companies).values({ id: companyId, name: "Scope Co", issuePrefix: `S${companyId.slice(0, 5).toUpperCase()}` } as typeof companies.$inferInsert);
    await db.insert(projects).values([
      { id: p1, companyId, name: "One", status: "planned" },
      { id: p2, companyId, name: "Two", status: "planned" },
    ] as Array<typeof projects.$inferInsert>);
    await db.insert(agents).values([
      { id: scopedAgent, companyId, name: "Project agent" },
      { id: companyWideAgent, companyId, name: "Company agent" },
    ] as Array<typeof agents.$inferInsert>);
    await db.insert(projectAccessMembers).values({ companyId, projectId: p1, subjectType: "agent", subjectId: scopedAgent });
    await db.insert(companySkillSources).values([
      { id: sources.companyWide, companyId, repositoryUrl: "https://example.test/all.git", fullName: "all", trackingRef: "main", accessScope: "company" },
      { id: sources.p1, companyId, repositoryUrl: "https://example.test/p1.git", fullName: "p1", trackingRef: "main", accessScope: "projects" },
      { id: sources.p2, companyId, repositoryUrl: "https://example.test/p2.git", fullName: "p2", trackingRef: "main", accessScope: "projects" },
    ] as Array<typeof companySkillSources.$inferInsert>);
    await db.insert(projectSkillSources).values([
      { companyId, projectId: p1, sourceId: sources.p1, repositoryUrl: "https://example.test/p1.git", trackingRef: "main" },
      { companyId, projectId: p2, sourceId: sources.p2, repositoryUrl: "https://example.test/p2.git", trackingRef: "main" },
    ] as Array<typeof projectSkillSources.$inferInsert>);
    await db.insert(issues).values([
      { id: tasks.p1, companyId, projectId: p1, title: "In one", status: "todo", priority: "medium" },
      { id: tasks.p2, companyId, projectId: p2, title: "In two", status: "todo", priority: "medium" },
      { id: tasks.loose, companyId, projectId: null, title: "No project", status: "todo", priority: "medium" },
      { id: tasks.assignedInP2, companyId, projectId: p2, title: "Assigned in two", status: "todo", priority: "medium", assigneeAgentId: scopedAgent },
    ] as Array<typeof issues.$inferInsert>);
  }, 120_000);

  afterAll(async () => {
    delete process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  it("limits project skill sources to the run's project while a run prepares skills", async () => {
    const actor = agentActor(companyWideAgent);
    const everywhere = await skillAccessService(db, actor).visibleSourceIds(companyId);
    expect(new Set(everywhere)).toEqual(new Set([sources.companyWide, sources.p1, sources.p2]));
    const inP1 = await withRunProjectSkillScope(p1, () => skillAccessService(db, actor).visibleSourceIds(companyId));
    expect(new Set(inP1)).toEqual(new Set([sources.companyWide, sources.p1]));
    const noProject = await withRunProjectSkillScope(null, () => skillAccessService(db, actor).visibleSourceIds(companyId));
    expect(noProject).toEqual([sources.companyWide]);
  });

  async function readableTasks(actor: AuthorizationActor) {
    const condition = await issueReadSqlCondition(db, actor);
    const rows = await db.select({ id: issues.id }).from(issues).where(and(eq(issues.companyId, companyId), condition));
    return new Set(rows.map((row) => row.id));
  }

  async function readableProjects(actor: AuthorizationActor) {
    const condition = await projectReadSqlCondition(db, actor);
    const rows = await db.select({ id: projects.id }).from(projects).where(and(eq(projects.companyId, companyId), condition));
    return new Set(rows.map((row) => row.id));
  }

  it("limits an agent acting for nobody to its projects (and tasks assigned to it)", async () => {
    const actor = agentActor(scopedAgent);
    expect(await readableProjects(actor)).toEqual(new Set([p1]));
    const seen = await readableTasks(actor);
    expect(seen.has(tasks.p1)).toBe(true);
    expect(seen.has(tasks.assignedInP2)).toBe(true);
    expect(seen.has(tasks.p2)).toBe(false);
    expect(seen.has(tasks.loose)).toBe(false);
  });

  it("leaves agents assigned to no project as company-wide tools", async () => {
    const actor = agentActor(companyWideAgent);
    expect(await readableProjects(actor)).toEqual(new Set([p1, p2]));
    const seen = await readableTasks(actor);
    expect([tasks.p1, tasks.p2, tasks.loose].every((id) => seen.has(id))).toBe(true);
  });
});
