/**
 * Personal agents (decision of 2026-12-02): a Member creates an agent for themselves. It always
 * acts as that Member, and only that Member and company owners/admins may see, run, change or
 * give it work.
 */
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agents, auditLogs, authUsers, companies, companyMemberships, createDb, projectAccessMembers, projects } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

// Never call the real provider: a saved key is treated as valid.
vi.mock("../services/ai-api-key-test.js", () => ({ validateAiApiKey: vi.fn(async () => undefined) }));

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
type Db = ReturnType<typeof createDb>;
type Actor = Express.Request["actor"];

describeEmbeddedPostgres("Members' personal agents", { concurrent: false }, () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let home = "";
  const companyId = randomUUID();
  const projectId = randomUUID();
  const roles = { owner: "owner", sumit: "project_member", ravi: "project_member", viewer: "viewer", operator: "operator" } as const;
  const u = Object.fromEntries(Object.keys(roles).map((key) => [key, `${key}-${randomUUID()}`])) as Record<keyof typeof roles, string>;
  let shared!: { connectionId: string; grantId: string };
  let personalAgentId = "";

  function actor(key: keyof typeof roles): Actor {
    return { type: "board", userId: u[key], source: "session", isInstanceAdmin: false, companyIds: [companyId],
      memberships: [{ companyId, membershipRole: roles[key], status: "active" }] };
  }
  async function app(key: keyof typeof roles) {
    const [{ agentRoutes }, { agentActingUserRoutes }, { errorHandler }] = await Promise.all([
      import("../routes/agents.js"), import("../routes/agent-acting-user.js"), import("../middleware/index.js"),
    ]);
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => { req.actor = actor(key); next(); });
    server.use("/api", agentRoutes(db));
    server.use("/api", agentActingUserRoutes(db));
    server.use(errorHandler);
    return server;
  }
  const sharedBinding = () => ({ provider: "anthropic", method: "api_key", mode: "shared", ...shared });

  beforeAll(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "paperclip-personal-agents-"));
    vi.stubEnv("PAPERCLIP_HOME", home);
    vi.stubEnv("PAPERCLIP_INSTANCE_ID", "personal-agents");
    vi.stubEnv("PAPERCLIP_IN_WORKTREE", "false");
    process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce";
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-personal-agents-");
    db = createDb(tempDb.connectionString);
    const now = new Date();
    await db.insert(authUsers).values(Object.entries(u).map(([key, id]) => ({ id, name: key, email: `${key}@example.test`, createdAt: now, updatedAt: now })));
    await db.insert(companies).values({ id: companyId, name: "Personal Co", issuePrefix: `P${companyId.slice(0, 5).toUpperCase()}`, defaultResponsibleUserId: u.owner } as typeof companies.$inferInsert);
    await db.insert(companyMemberships).values(Object.entries(roles).map(([key, role]) => ({
      companyId, principalType: "user", principalId: u[key as keyof typeof roles], status: "active", membershipRole: role,
    })));
    await db.insert(projects).values({ id: projectId, companyId, name: "Work", status: "planned" } as typeof projects.$inferInsert);
    await db.insert(projectAccessMembers).values([
      { companyId, projectId, subjectType: "user", subjectId: u.sumit, role: "developer" },
      { companyId, projectId, subjectType: "user", subjectId: u.ravi, role: "developer" },
    ]);
    const { aiConnectionService } = await import("../services/ai-connections.js");
    shared = await aiConnectionService(db).save(companyId, u.owner, {
      provider: "anthropic", method: "api_key", name: "Team Claude", ownership: "shared", agentIds: [], allAgents: true, apiKey: "fixture-key",
    }, "fixture-key");
  }, 180_000);

  afterAll(async () => {
    delete process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
    vi.unstubAllEnvs();
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
    if (home) await rm(home, { recursive: true, force: true });
  });

  it("lets a Member create an agent that is fixed to them", async () => {
    const res = await request(await app("sumit")).post(`/api/companies/${companyId}/personal-agents`)
      .send({ name: "Sumit's helper", adapterType: "claude_local", aiConnection: sharedBinding() });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    personalAgentId = res.body.id;
    const [row] = await db.select().from(agents).where(eq(agents.id, personalAgentId));
    expect(row).toMatchObject({ personalOwnerUserId: u.sumit, actingUserId: u.sumit, createdByUserId: u.sumit });
    expect((row!.permissions as Record<string, unknown>).canCreateAgents).toBe(false);
    const audit = await db.select().from(auditLogs).where(eq(auditLogs.action, "agent.personal_created"));
    expect(audit).toHaveLength(1);
  });

  it("refuses host commands, other agent types and viewers", async () => {
    const sumit = await app("sumit");
    const withCommand = await request(sumit).post(`/api/companies/${companyId}/personal-agents`)
      .send({ name: "x", adapterType: "claude_local", aiConnection: sharedBinding(), adapterConfig: { command: "/bin/sh" } });
    expect(withCommand.status).toBe(400);
    const processAgent = await request(sumit).post(`/api/companies/${companyId}/personal-agents`)
      .send({ name: "x", adapterType: "process", aiConnection: sharedBinding() });
    expect(processAgent.status).toBe(400);
    const general = await request(sumit).post(`/api/companies/${companyId}/agents`)
      .send({ name: "x", adapterType: "claude_local" });
    expect(general.status).toBe(403);
    const viewer = await request(await app("viewer")).post(`/api/companies/${companyId}/personal-agents`)
      .send({ name: "x", adapterType: "claude_local", aiConnection: sharedBinding() });
    expect(viewer.status).toBe(403);
  });

  it("hides it from everyone but its owner, even the company owner", async () => {
    for (const key of ["ravi", "operator", "owner"] as const) {
      const other = await app(key);
      expect((await request(other).get(`/api/agents/${personalAgentId}`)).status, key).toBe(404);
      const list = await request(other).get(`/api/companies/${companyId}/agents`);
      expect(list.status).toBe(200);
      expect(list.body.map((agent: { id: string }) => agent.id)).not.toContain(personalAgentId);
      const wake = await request(other).post(`/api/agents/${personalAgentId}/wakeup`).send({ source: "on_demand" });
      expect([403, 404], key).toContain(wake.status);
    }
    expect((await request(await app("sumit")).get(`/api/agents/${personalAgentId}`)).status).toBe(200);
  });

  it("lets nobody else give it work", async () => {
    const { authorizationService } = await import("../services/authorization.js");
    const authz = authorizationService(db);
    const assign = (key: keyof typeof roles) => authz.decide({
      actor: actor(key), action: "tasks:assign",
      resource: { type: "issue", companyId, projectId, assigneeAgentId: personalAgentId, assigneeUserId: null },
    });
    expect((await assign("ravi")).allowed).toBe(false);
    expect((await assign("operator")).allowed).toBe(false);
    expect((await assign("owner")).allowed).toBe(false);
    expect((await assign("sumit")).allowed).toBe(true);
  });

  it("lets the owner rename it, but not change commands, its person, or its type", async () => {
    const sumit = await app("sumit");
    const rename = await request(sumit).patch(`/api/agents/${personalAgentId}`).send({ name: "Sumit's builder" });
    expect(rename.status, JSON.stringify(rename.body)).toBe(200);
    const command = await request(sumit).patch(`/api/agents/${personalAgentId}`).send({ adapterConfig: { command: "/bin/sh" } });
    expect(command.status).toBe(403);
    const env = await request(sumit).patch(`/api/agents/${personalAgentId}`).send({ adapterConfig: { env: { X: "1" } } });
    expect(env.status).toBe(403);
    const type = await request(sumit).patch(`/api/agents/${personalAgentId}`).send({ adapterType: "process" });
    expect(type.status).toBe(403);
    const acting = await request(sumit).put(`/api/agents/${personalAgentId}/acting-user`).send({ userId: u.ravi });
    expect(acting.status).toBe(409);
    const other = await request(await app("ravi")).patch(`/api/agents/${personalAgentId}`).send({ name: "mine now" });
    expect([403, 404]).toContain(other.status);
    const [row] = await db.select().from(agents).where(eq(agents.id, personalAgentId));
    expect(row).toMatchObject({ name: "Sumit's builder", actingUserId: u.sumit });
  });

  it("lets a Member save their own AI account and use it for their agent", async () => {
    const { aiConnectionRoutes } = await import("../routes/ai-connections.js");
    const { errorHandler } = await import("../middleware/index.js");
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => { req.actor = actor("ravi"); next(); });
    server.use("/api", aiConnectionRoutes(db));
    server.use(errorHandler);
    const saved = await request(server).post(`/api/companies/${companyId}/ai-connections`)
      .send({ provider: "anthropic", method: "api_key", name: "Ravi's Claude", ownership: "personal", apiKey: "fixture-ravi-key" });
    expect(saved.status, JSON.stringify(saved.body)).toBeLessThan(300);
    const sharing = await request(server).post(`/api/companies/${companyId}/ai-connections`)
      .send({ provider: "anthropic", method: "api_key", name: "For everyone", ownership: "shared", allAgents: true, apiKey: "fixture-key-2" });
    expect(sharing.status).toBe(403);
    const created = await request(await app("ravi")).post(`/api/companies/${companyId}/personal-agents`).send({
      name: "Ravi's helper", adapterType: "claude_local",
      aiConnection: { provider: "anthropic", method: "api_key", mode: "delegated", connectionId: saved.body.connectionId, grantId: saved.body.grantId },
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    // Someone else's personal account cannot be used.
    const borrowed = await request(await app("sumit")).post(`/api/companies/${companyId}/personal-agents`).send({
      name: "Borrowed", adapterType: "claude_local",
      aiConnection: { provider: "anthropic", method: "api_key", mode: "delegated", connectionId: saved.body.connectionId, grantId: saved.body.grantId },
    });
    expect(borrowed.status).toBeGreaterThanOrEqual(400);
  });

  it("keeps every person's agent private, including from the instance admin", async () => {
    // The company owner sets up a full agent with the normal route: it is theirs alone.
    const { principalPermissionGrants } = await import("@paperclipai/db");
    await db.insert(principalPermissionGrants).values({ companyId, principalType: "user", principalId: u.owner, permissionKey: "agents:create" });
    const created = await request(await app("owner")).post(`/api/companies/${companyId}/agents`)
      .send({ name: "Owner's builder", adapterType: "claude_local" });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const [row] = await db.select().from(agents).where(eq(agents.id, created.body.id));
    expect(row!.personalOwnerUserId).toBe(u.owner);
    expect((await request(await app("sumit")).get(`/api/agents/${created.body.id}`)).status).toBe(404);
    const sumitList = await request(await app("sumit")).get(`/api/companies/${companyId}/agents`);
    expect(sumitList.body.map((agent: { id: string }) => agent.id)).not.toContain(created.body.id);
    // The instance admin (server operator) does not see Sumit's agent either.
    const [{ agentRoutes }, { errorHandler }] = await Promise.all([import("../routes/agents.js"), import("../middleware/index.js")]);
    const operator = express();
    operator.use(express.json());
    operator.use((req, _res, next) => { req.actor = { ...actor("owner"), isInstanceAdmin: true }; next(); });
    operator.use("/api", agentRoutes(db));
    operator.use(errorHandler);
    expect((await request(operator).get(`/api/agents/${personalAgentId}`)).status).toBe(404);
    expect((await request(operator).get(`/api/agents/${created.body.id}`)).status).toBe(200);
  });

  it("removes the old role's grants when a person's role is lowered", async () => {
    const { principalPermissionGrants } = await import("@paperclipai/db");
    const { revokeGrantsDroppedByRoleChange } = await import("../services/principal-access-compatibility.js");
    const { grantsForHumanRole } = await import("../services/company-member-roles.js");
    await db.insert(principalPermissionGrants).values(grantsForHumanRole("operator").map((grant) => ({
      companyId, principalType: "user" as const, principalId: u.ravi, permissionKey: grant.permissionKey,
    }))).onConflictDoNothing();
    const removed = await revokeGrantsDroppedByRoleChange(db, { companyId, principalId: u.ravi, fromRole: "operator", toRole: "project_member" });
    expect(removed).toContain("agents:create");
    const left = (await db.select({ key: principalPermissionGrants.permissionKey }).from(principalPermissionGrants)
      .where(eq(principalPermissionGrants.principalId, u.ravi))).map((row) => row.key);
    expect(left).not.toContain("agents:create");
    expect(left).toEqual(expect.arrayContaining(grantsForHumanRole("project_member").map((grant) => grant.permissionKey)));
  });

  it("always runs as its owner, whoever is responsible for the task", async () => {
    const { createHeartbeatRunPreparation } = await import("../services/heartbeat/run-preparation.js");
    const contextSnapshot: Record<string, unknown> = { responsibleUserId: u.owner };
    const person = await createHeartbeatRunPreparation(db).resolveResponsibleUserIdForRunSeed({
      companyId, contextSnapshot, agentId: personalAgentId,
      issueContext: { id: randomUUID(), responsibleUserId: u.ravi, parentId: null },
      routineEnvContext: null as never,
    });
    expect(person).toBe(u.sumit);
  });
});
