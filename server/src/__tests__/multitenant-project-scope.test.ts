/**
 * Phase 3 isolation: people with project-scoped company roles (manager, member,
 * viewer) see and change only the projects they are assigned to, through the real
 * routes, the real authorization service and a migrated Postgres.
 */

import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  authUsers,
  companies,
  companyMemberships,
  createDb,
  issues,
  projectAccessMembers,
  projects,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

vi.mock("../services/issue-assignment-wakeup.js", () => ({ queueIssueAssignmentWakeup: vi.fn() }));

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
type Db = ReturnType<typeof createDb>;
type Actor = Express.Request["actor"];

describeEmbeddedPostgres("project-scoped roles", { concurrent: false }, () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const savedPrivacyMode = process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;

  const companyId = randomUUID();
  const otherCompanyId = randomUUID();
  const u = {
    owner: `owner-${randomUUID()}`,
    operator: `operator-${randomUUID()}`,
    memberA: `member-a-${randomUUID()}`,
    memberB: `member-b-${randomUUID()}`,
    readOnlyMember: `member-ro-${randomUUID()}`,
    viewer: `viewer-${randomUUID()}`,
    manager: `manager-${randomUUID()}`,
    outsider: `outsider-${randomUUID()}`,
  };
  const roles: Record<keyof typeof u, string> = {
    owner: "owner", operator: "operator", memberA: "project_member", memberB: "project_member",
    readOnlyMember: "project_member", viewer: "viewer", manager: "manager", outsider: "owner",
  };
  const p = { p1: randomUUID(), p2: randomUUID(), p3: randomUUID(), foreign: randomUUID() };
  const i = { p1: randomUUID(), p2: randomUUID(), p3: randomUUID(), loose: randomUUID(), ownLoose: randomUUID(), foreign: randomUUID(), childOfP3: randomUUID() };

  function actor(key: keyof typeof u): Actor {
    const company = key === "outsider" ? otherCompanyId : companyId;
    return {
      type: "board",
      userId: u[key],
      source: "session",
      isInstanceAdmin: false,
      companyIds: [company],
      memberships: [{ companyId: company, membershipRole: roles[key], status: "active" }],
    };
  }

  async function app(key: keyof typeof u) {
    const [{ issueRoutes }, { projectRoutes }, { accessRoutes }, { errorHandler }] = await Promise.all([
      import("../routes/issues.js"),
      import("../routes/projects.js"),
      import("../routes/access.js"),
      import("../middleware/index.js"),
    ]);
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => {
      req.actor = actor(key);
      next();
    });
    server.use("/api", issueRoutes(db, {} as never));
    server.use("/api", projectRoutes(db));
    server.use("/api", accessRoutes(db, { deploymentMode: "authenticated", deploymentExposure: "private", bindHost: "127.0.0.1", allowedHostnames: [] }));
    server.use(errorHandler);
    return server;
  }

  beforeAll(async () => {
    process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce";
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-project-scope-");
    db = createDb(tempDb.connectionString);
    await Promise.all([import("../routes/issues.js"), import("../routes/projects.js"), import("../routes/access.js")]);
    const now = new Date();
    await db.insert(companies).values([
      { id: companyId, name: "Scoped Co", issuePrefix: `S${companyId.slice(0, 5).toUpperCase()}` },
      { id: otherCompanyId, name: "Other Co", issuePrefix: `O${otherCompanyId.slice(0, 5).toUpperCase()}` },
    ] as Array<typeof companies.$inferInsert>);
    await db.insert(authUsers).values(Object.entries(u).map(([key, id]) => ({
      id, name: `User ${key}`, email: `${key}@example.test`, image: `https://example.test/${key}.png`, createdAt: now, updatedAt: now,
    })));
    await db.insert(companyMemberships).values(Object.entries(u).map(([key, id]) => ({
      companyId: key === "outsider" ? otherCompanyId : companyId,
      principalType: "user",
      principalId: id,
      status: "active",
      membershipRole: roles[key as keyof typeof u],
    })));
    await db.insert(projects).values([
      { id: p.p1, companyId, name: "Project One", status: "planned" },
      { id: p.p2, companyId, name: "Project Two", status: "planned" },
      { id: p.p3, companyId, name: "Project Three (admins only)", status: "planned" },
      { id: p.foreign, companyId: otherCompanyId, name: "Foreign project", status: "planned" },
    ] as Array<typeof projects.$inferInsert>);
    await db.insert(projectAccessMembers).values([
      { companyId, projectId: p.p1, subjectType: "user", subjectId: u.memberA, role: "developer" },
      { companyId, projectId: p.p1, subjectType: "user", subjectId: u.readOnlyMember, role: "viewer" },
      { companyId, projectId: p.p1, subjectType: "user", subjectId: u.viewer, role: "viewer" },
      { companyId, projectId: p.p1, subjectType: "user", subjectId: u.manager, role: "project_admin" },
      { companyId, projectId: p.p2, subjectType: "user", subjectId: u.memberB, role: "developer" },
    ]);
    const issue = (id: string, company: string, identifier: string, projectId: string | null, createdByUserId: string) => ({
      id, companyId: company, identifier, title: identifier, status: "todo", priority: "medium", projectId, createdByUserId,
    });
    await db.insert(issues).values([
      issue(i.p1, companyId, "SCP-1", p.p1, u.owner),
      issue(i.p2, companyId, "SCP-2", p.p2, u.owner),
      issue(i.p3, companyId, "SCP-3", p.p3, u.owner),
      issue(i.loose, companyId, "SCP-4", null, u.owner),
      issue(i.ownLoose, companyId, "SCP-5", null, u.memberA),
      issue(i.foreign, otherCompanyId, "OTH-1", p.foreign, u.outsider),
    ] as Array<typeof issues.$inferInsert>);
    // A task in P1 whose parent sits in the admins-only project P3.
    await db.insert(issues).values({ ...issue(i.childOfP3, companyId, "SCP-6", p.p1, u.owner), parentId: i.p3 } as typeof issues.$inferInsert);
  }, 180_000);

  afterAll(async () => {
    if (savedPrivacyMode === undefined) delete process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
    else process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = savedPrivacyMode;
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  const projectIds = (body: Array<{ id: string }>) => body.map((row) => row.id).sort();

  it("lists only assigned projects to project-scoped roles, and every project to company-wide roles", async () => {
    expect(projectIds((await request(await app("memberA")).get(`/api/companies/${companyId}/projects`)).body)).toEqual([p.p1]);
    expect(projectIds((await request(await app("memberB")).get(`/api/companies/${companyId}/projects`)).body)).toEqual([p.p2]);
    expect(projectIds((await request(await app("viewer")).get(`/api/companies/${companyId}/projects`)).body)).toEqual([p.p1]);
    expect(projectIds((await request(await app("owner")).get(`/api/companies/${companyId}/projects`)).body))
      .toEqual([p.p1, p.p2, p.p3].sort());
    expect(projectIds((await request(await app("operator")).get(`/api/companies/${companyId}/projects`)).body))
      .toEqual([p.p1, p.p2, p.p3].sort());
  });

  it("answers 404 for another member's project and its tasks, exactly like a missing one", async () => {
    const memberA = await app("memberA");
    const missing = await request(memberA).get(`/api/projects/${randomUUID()}`);
    const otherProject = await request(memberA).get(`/api/projects/${p.p2}`);
    expect(otherProject.status).toBe(404);
    expect(otherProject.body).toEqual(missing.body);
    expect((await request(memberA).get(`/api/projects/${p.p3}`)).status).toBe(404);
    expect((await request(memberA).get(`/api/projects/${p.foreign}`)).status).toBe(404);

    expect((await request(memberA).get(`/api/issues/${i.p1}`)).status).toBe(200);
    expect((await request(memberA).get(`/api/issues/${i.p2}`)).status).toBe(404);
    expect((await request(memberA).get(`/api/issues/${i.p3}`)).status).toBe(404);
    expect((await request(memberA).get(`/api/issues/${i.foreign}`)).status).toBe(404);
    expect((await request(memberA).patch(`/api/issues/${i.p2}`).send({ title: "hijack" })).status).toBe(404);
    expect((await request(memberA).patch(`/api/projects/${p.p2}`).send({ name: "hijack" })).status).toBe(404);
  });

  it("does not reveal a parent task from a project the reader is not on", async () => {
    const asMember = await request(await app("memberA")).get(`/api/issues/${i.childOfP3}`);
    expect(asMember.status).toBe(200);
    expect(asMember.body.ancestors ?? []).toEqual([]);
    expect(JSON.stringify(asMember.body)).not.toContain("SCP-3");
    const asOwner = await request(await app("owner")).get(`/api/issues/${i.childOfP3}`);
    expect((asOwner.body.ancestors as Array<{ id: string }>).map((ancestor) => ancestor.id)).toEqual([i.p3]);
  });

  it("shows project-scoped roles only their own unprojected tasks", async () => {
    const memberA = await app("memberA");
    expect((await request(memberA).get(`/api/issues/${i.ownLoose}`)).status).toBe(200);
    expect((await request(memberA).get(`/api/issues/${i.loose}`)).status).toBe(404);
    const list = await request(memberA).get(`/api/companies/${companyId}/issues`);
    expect(list.status).toBe(200);
    const ids = (list.body as Array<{ id: string }>).map((row) => row.id).sort();
    expect(ids).toEqual([i.p1, i.ownLoose, i.childOfP3].sort());
    // A company-wide role still sees the unprojected task.
    expect((await request(await app("operator")).get(`/api/issues/${i.loose}`)).status).toBe(200);
  });

  it("lets a project viewer read but not change tasks", async () => {
    const readOnly = await app("readOnlyMember");
    expect((await request(readOnly).get(`/api/issues/${i.p1}`)).status).toBe(200);
    const patch = await request(readOnly).patch(`/api/issues/${i.p1}`).send({ title: "edited by a viewer" });
    expect(patch.status).toBe(403);
    const comment = await request(readOnly).post(`/api/issues/${i.p1}/comments`).send({ body: "hello" });
    expect(comment.status).toBe(403);
    // The company viewer role is read-only everywhere.
    expect((await request(await app("viewer")).patch(`/api/issues/${i.p1}`).send({ title: "x" })).status).toBe(403);
    const createAsViewer = await request(readOnly).post(`/api/companies/${companyId}/issues`).send({ title: "new", projectId: p.p1 });
    expect(createAsViewer.status).toBe(403);
    const createElsewhere = await request(await app("memberA")).post(`/api/companies/${companyId}/issues`).send({ title: "new", projectId: p.p2 });
    expect(createElsewhere.status, JSON.stringify(createElsewhere.body)).toBe(404);
    const createOwn = await request(await app("memberA")).post(`/api/companies/${companyId}/issues`).send({ title: "new", projectId: p.p1 });
    expect(createOwn.status).toBe(201);
    // A developer on the project can change it.
    expect((await request(await app("memberA")).patch(`/api/issues/${i.p1}`).send({ title: "edited by a developer" })).status).toBe(200);
  });

  it("keeps project creation and project settings with the right roles", async () => {
    const create = await request(await app("memberA")).post(`/api/companies/${companyId}/projects`).send({ name: "Sneaky" });
    expect(create.status).toBe(403);
    expect((await request(await app("memberA")).patch(`/api/projects/${p.p1}`).send({ name: "Renamed by developer" })).status).toBe(403);
    expect((await request(await app("manager")).patch(`/api/projects/${p.p1}`).send({ name: "Renamed by manager" })).status).toBe(200);
  });

  it("lets a project's manager manage its members and roles, but not a developer", async () => {
    const add = await request(await app("manager")).post(`/api/projects/${p.p1}/access-members`)
      .send({ subjectType: "user", subjectId: u.memberB, role: "viewer" });
    expect(add.status).toBe(201);
    expect(add.body).toMatchObject({ subjectId: u.memberB, role: "viewer" });
    const promote = await request(await app("manager")).patch(`/api/projects/${p.p1}/access-members/${add.body.id}`)
      .send({ role: "developer" });
    expect(promote.status, JSON.stringify(promote.body)).toBe(200);
    expect(promote.body.role).toBe("developer");
    expect(projectIds((await request(await app("memberB")).get(`/api/companies/${companyId}/projects`)).body)).toEqual([p.p1, p.p2].sort());

    const denied = await request(await app("memberA")).post(`/api/projects/${p.p1}/access-members`)
      .send({ subjectType: "user", subjectId: u.operator, role: "viewer" });
    expect(denied.status).toBe(403);
    // The manager cannot reach a project they are not on.
    const elsewhere = await request(await app("manager")).post(`/api/projects/${p.p3}/access-members`)
      .send({ subjectType: "user", subjectId: u.memberA });
    expect(elsewhere.status).toBe(404);
  });

  it("shows project-scoped roles only co-members in the directory, name and avatar only", async () => {
    const res = await request(await app("readOnlyMember")).get(`/api/companies/${companyId}/user-directory`);
    expect(res.status).toBe(200);
    const users = res.body.users as Array<{ principalId: string; membershipRole: unknown; user: { email: unknown; name: string; image: string } }>;
    const ids = users.map((entry) => entry.principalId).sort();
    expect(ids).toContain(u.memberA);
    expect(ids).toContain(u.manager);
    expect(ids).not.toContain(u.owner);
    expect(ids).not.toContain(u.operator);
    for (const entry of users) {
      expect(entry.user.email).toBeNull();
      expect(entry.membershipRole).toBeNull();
      expect(entry.user.name).toBeTruthy();
    }
    expect(JSON.stringify(res.body)).not.toContain("@example.test");

    const members = await request(await app("readOnlyMember")).get(`/api/projects/${p.p1}/access-members`);
    expect(members.status).toBe(200);
    expect(JSON.stringify(members.body)).not.toContain("@example.test");

    const full = await request(await app("operator")).get(`/api/companies/${companyId}/user-directory`);
    expect(full.body.users.length).toBe(7);
  });
});
