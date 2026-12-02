/**
 * "Stop agent" on a task (decision of 2026-12-02): stops the task's waiting and running runs
 * and removes the agent, so nothing restarts; anyone who may change the task can do it.
 */
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agents, auditLogs, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issues, projectAccessMembers, projects } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

vi.mock("../services/issue-assignment-wakeup.js", () => ({ queueIssueAssignmentWakeup: vi.fn() }));

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
type Db = ReturnType<typeof createDb>;
type Actor = Express.Request["actor"];

describeEmbeddedPostgres("Stop agent on a task", { concurrent: false }, () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const companyId = randomUUID();
  const projectId = randomUUID();
  const agentId = randomUUID();
  const otherAgentId = randomUUID();
  const taskId = randomUUID();
  const otherTaskId = randomUUID();
  const u = { developer: `dev-${randomUUID()}`, viewer: `viewer-${randomUUID()}` };

  function actor(key: keyof typeof u): Actor {
    return { type: "board", userId: u[key], source: "session", isInstanceAdmin: false, companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "project_member", status: "active" }] };
  }
  async function app(key: keyof typeof u) {
    const [{ agentRoutes }, { errorHandler }] = await Promise.all([import("../routes/agents.js"), import("../middleware/index.js")]);
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => { req.actor = actor(key); next(); });
    server.use("/api", agentRoutes(db));
    server.use(errorHandler);
    return server;
  }

  beforeAll(async () => {
    process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce";
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-stop-agent-");
    db = createDb(tempDb.connectionString);
    await import("../routes/agents.js");
    const now = new Date();
    await db.insert(companies).values({ id: companyId, name: "Stop Co", issuePrefix: `S${companyId.slice(0, 5).toUpperCase()}` } as typeof companies.$inferInsert);
    await db.insert(authUsers).values(Object.entries(u).map(([key, id]) => ({ id, name: key, email: `${key}@example.test`, createdAt: now, updatedAt: now })));
    await db.insert(companyMemberships).values(Object.values(u).map((id) => ({ companyId, principalType: "user", principalId: id, status: "active", membershipRole: "project_member" })));
    await db.insert(projects).values({ id: projectId, companyId, name: "Work", status: "planned" } as typeof projects.$inferInsert);
    await db.insert(projectAccessMembers).values([
      { companyId, projectId, subjectType: "user", subjectId: u.developer, role: "developer" },
      { companyId, projectId, subjectType: "user", subjectId: u.viewer, role: "viewer" },
    ]);
    await db.insert(agents).values([
      { id: agentId, companyId, name: "Builder" },
      { id: otherAgentId, companyId, name: "Other" },
    ] as Array<typeof agents.$inferInsert>);
    await db.insert(issues).values([
      { id: taskId, companyId, projectId, title: "Build it", status: "todo", priority: "medium", assigneeAgentId: agentId, identifier: "STOP-1" },
      { id: otherTaskId, companyId, projectId, title: "Something else", status: "todo", priority: "medium", assigneeAgentId: agentId, identifier: "STOP-2" },
    ] as Array<typeof issues.$inferInsert>);
    await db.insert(heartbeatRuns).values([
      { companyId, agentId, status: "queued", issueId: taskId, contextSnapshot: { issueId: taskId } },
      { companyId, agentId, status: "queued", issueId: otherTaskId, contextSnapshot: { issueId: otherTaskId } },
    ] as Array<typeof heartbeatRuns.$inferInsert>);
  }, 180_000);

  afterAll(async () => {
    delete process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  it("does not let a project viewer stop the agent", async () => {
    const res = await request(await app("viewer")).post(`/api/issues/${taskId}/stop-agent`).send({});
    expect([403, 404]).toContain(res.status);
    const [task] = await db.select().from(issues).where(eq(issues.id, taskId));
    expect(task!.assigneeAgentId).toBe(agentId);
  });

  it("stops this task's runs and removes the agent, leaving the agent's other tasks alone", async () => {
    const res = await request(await app("developer")).post(`/api/issues/${taskId}/stop-agent`).send({});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ unassigned: true, agentId });
    expect(res.body.cancelledRunIds).toHaveLength(1);
    const [task] = await db.select().from(issues).where(eq(issues.id, taskId));
    expect(task!.assigneeAgentId).toBeNull();
    const runs = await db.select().from(heartbeatRuns);
    expect(runs.find((run) => run.issueId === taskId)!.status).toBe("cancelled");
    // The other task's run is untouched by the stop (the scheduler may have started it meanwhile).
    expect(runs.find((run) => run.issueId === otherTaskId)!.status).not.toBe("cancelled");
    const [other] = await db.select().from(issues).where(eq(issues.id, otherTaskId));
    expect(other!.assigneeAgentId).toBe(agentId);
    const audit = await db.select().from(auditLogs).where(eq(auditLogs.action, "agent.stopped"));
    expect(audit).toHaveLength(1);
  });

  it("refuses the old Stop run to a viewer, and allows it to someone who can change the task", async () => {
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: otherAgentId, status: "queued", issueId: otherTaskId, contextSnapshot: { issueId: otherTaskId } } as typeof heartbeatRuns.$inferInsert).returning();
    const viewer = await request(await app("viewer")).post(`/api/heartbeat-runs/${run!.id}/cancel`).send({});
    expect([403, 404]).toContain(viewer.status);
    const [still] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id));
    expect(still!.status).not.toBe("cancelled");
    const developer = await request(await app("developer")).post(`/api/heartbeat-runs/${run!.id}/cancel`).send({});
    expect(developer.status).toBe(200);
    const [after] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id));
    expect(after!.status).toBe("cancelled");
  });

  it("is harmless on a task with no agent", async () => {
    const res = await request(await app("developer")).post(`/api/issues/${taskId}/stop-agent`).send({});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ unassigned: false, cancelledRunIds: [] });
  });
});
