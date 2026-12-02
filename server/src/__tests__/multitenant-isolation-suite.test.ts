/**
 * Phase 9 isolation suite (docs/MULTITENANT_PLAN.md §11). Two companies, people with
 * project-scoped roles in different projects, and the multi-tenant resources: tasks,
 * projects, integrations, notifications, GitLab credentials, budgets, audit logs. It
 * checks, through the real routes and a migrated Postgres, that:
 * - nobody reaches another company's resources;
 * - inside a company, project-scoped people see only their projects (hidden = 404);
 * - no response ever contains a stored secret.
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
  gitlabInstances,
  issues,
  notifications,
  principalPermissionGrants,
  projectAccessMembers,
  projects,
  userGitlabCredentials,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { encryptCredential } from "../secrets/credential-envelope.js";
import { gitlabCredentialAad } from "../services/gitlab/gitlab-credentials.js";
import { grantsForHumanRole } from "../services/company-member-roles.js";
import { recordAuditEvent } from "../services/audit-logs.js";

vi.mock("../services/issue-assignment-wakeup.js", () => ({ queueIssueAssignmentWakeup: vi.fn() }));

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
type Db = ReturnType<typeof createDb>;
type Actor = Express.Request["actor"];

const SECRETS = {
  gitlabA: "glpat-ALICE-SECRET-0001",
  gitlabB: "glpat-BOB-SECRET-0002",
  planeKey: "plane_api_SECRET_KEY_0003",
  planeWebhook: "plane_wh_SECRET_0004",
  zammadToken: "zammad-SECRET-TOKEN-0005",
  zammadWebhook: "zammad-hmac-SECRET-0006",
  otherCompanyKey: "plane_api_OTHERCO_0007",
};

describeEmbeddedPostgres("multi-tenant isolation suite", { concurrent: false }, () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const A = randomUUID();
  const B = randomUUID();
  const p1 = randomUUID();
  const p2 = randomUUID();
  const pB = randomUUID();
  const i1 = randomUUID();
  const i2 = randomUUID();
  const iB = randomUUID();
  const u = {
    owner: `owner-${randomUUID()}`,
    memberA: `member-a-${randomUUID()}`,
    memberB: `member-b-${randomUUID()}`,
    viewer: `viewer-${randomUUID()}`,
    ownerB: `owner-b-${randomUUID()}`,
  };
  const roles: Record<keyof typeof u, string> = { owner: "owner", memberA: "project_member", memberB: "project_member", viewer: "viewer", ownerB: "owner" };
  const companyOf = (key: keyof typeof u) => (key === "ownerB" ? B : A);
  const ids = { planeP1: "", zammadP2: "", planeB: "" };
  const bodies: string[] = [];

  function actor(key: keyof typeof u): Actor {
    return {
      type: "board", userId: u[key], source: "session", isInstanceAdmin: false,
      companyIds: [companyOf(key)], memberships: [{ companyId: companyOf(key), membershipRole: roles[key], status: "active" }],
    };
  }

  async function app(key: keyof typeof u) {
    const [{ issueRoutes }, { projectRoutes }, { integrationRoutes }, { meRoutes }, { auditLogRoutes }, { userBudgetRoutes }, { gitlabRoutes }, { integrationDeliveryService }, { errorHandler }] = await Promise.all([
      import("../routes/issues.js"), import("../routes/projects.js"), import("../routes/integrations.js"), import("../routes/me.js"),
      import("../routes/audit-logs.js"), import("../routes/user-budgets.js"), import("../routes/gitlab.js"),
      import("../integrations/integration-delivery.js"), import("../middleware/index.js"),
    ]);
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => {
      req.actor = actor(key);
      next();
    });
    server.use("/api", issueRoutes(db, {} as never));
    server.use("/api", projectRoutes(db));
    server.use("/api", integrationRoutes(db, { delivery: integrationDeliveryService(db), publicBaseUrl: "https://paperclip.example" }));
    server.use("/api", meRoutes(db));
    server.use("/api", auditLogRoutes(db));
    server.use("/api", userBudgetRoutes(db));
    server.use("/api", gitlabRoutes(db, { publicBaseUrl: "https://paperclip.example" }));
    server.use(errorHandler);
    return server;
  }

  async function get(key: keyof typeof u, path: string) {
    const res = await request(await app(key)).get(`/api${path}`);
    bodies.push(res.text);
    return res;
  }

  beforeAll(async () => {
    process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce";
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-isolation-suite-");
    db = createDb(tempDb.connectionString);
    await Promise.all([import("../routes/issues.js"), import("../routes/projects.js")]);
    const now = new Date();
    await db.insert(companies).values([
      { id: A, name: "Alpha", issuePrefix: `A${A.slice(0, 5).toUpperCase()}` },
      { id: B, name: "Beta", issuePrefix: `B${B.slice(0, 5).toUpperCase()}` },
    ] as Array<typeof companies.$inferInsert>);
    await db.insert(authUsers).values(Object.entries(u).map(([key, id]) => ({ id, name: `User ${key}`, email: `${key}@example.test`, createdAt: now, updatedAt: now })));
    await db.insert(companyMemberships).values(Object.entries(u).map(([key, id]) => ({
      companyId: companyOf(key as keyof typeof u), principalType: "user", principalId: id, status: "active", membershipRole: roles[key as keyof typeof u],
    })));
    for (const [key, company] of [["owner", A], ["ownerB", B]] as const) {
      await db.insert(principalPermissionGrants).values(grantsForHumanRole("owner").map((grant) => ({
        companyId: company, principalType: "user", principalId: u[key], permissionKey: grant.permissionKey,
      })));
    }
    await db.insert(projects).values([
      { id: p1, companyId: A, name: "Alpha One", status: "planned" },
      { id: p2, companyId: A, name: "Alpha Two", status: "planned" },
      { id: pB, companyId: B, name: "Beta One", status: "planned" },
    ] as Array<typeof projects.$inferInsert>);
    await db.insert(projectAccessMembers).values([
      { companyId: A, projectId: p1, subjectType: "user", subjectId: u.memberA, role: "developer" },
      { companyId: A, projectId: p2, subjectType: "user", subjectId: u.memberB, role: "developer" },
      { companyId: A, projectId: p1, subjectType: "user", subjectId: u.viewer, role: "viewer" },
    ]);
    await db.insert(issues).values([
      { id: i1, companyId: A, projectId: p1, title: "Alpha one task", status: "todo", priority: "medium", identifier: "ALP-1", createdByUserId: u.owner },
      { id: i2, companyId: A, projectId: p2, title: "Alpha two task", status: "todo", priority: "medium", identifier: "ALP-2", createdByUserId: u.owner },
      { id: iB, companyId: B, projectId: pB, title: "Beta task", status: "todo", priority: "medium", identifier: "BET-1", createdByUserId: u.ownerB },
    ] as Array<typeof issues.$inferInsert>);

    const ownerApp = await app("owner");
    const plane = await request(ownerApp).post(`/api/companies/${A}/integrations`).send({
      type: "plane", name: "Plane", projectId: p1, config: { workspaceSlug: "alpha", planeProjectId: randomUUID() },
      credential: { apiKey: SECRETS.planeKey }, webhookSecret: SECRETS.planeWebhook,
    });
    ids.planeP1 = plane.body.integration.id;
    const zammad = await request(ownerApp).post(`/api/companies/${A}/integrations`).send({
      type: "zammad", name: "Desk", projectId: p2, config: { baseUrl: "https://desk.alpha.example" },
      credential: { accessToken: SECRETS.zammadToken }, webhookSecret: SECRETS.zammadWebhook,
    });
    ids.zammadP2 = zammad.body.integration.id;
    const planeB = await request(await app("ownerB")).post(`/api/companies/${B}/integrations`).send({
      type: "plane", name: "Beta Plane", projectId: pB, config: { workspaceSlug: "beta", planeProjectId: randomUUID() }, credential: { apiKey: SECRETS.otherCompanyKey },
    });
    ids.planeB = planeB.body.integration.id;

    const [instance] = await db.insert(gitlabInstances).values({ companyId: A, baseUrl: "https://gitlab.alpha.example", label: "GitLab" }).returning();
    await db.insert(userGitlabCredentials).values([
      { companyId: A, gitlabInstanceId: instance!.id, userId: u.memberA, tokenLast4: "0001", credentialCiphertext: encryptCredential(SECRETS.gitlabA, gitlabCredentialAad(A, instance!.id, u.memberA)) as never },
      { companyId: A, gitlabInstanceId: instance!.id, userId: u.memberB, tokenLast4: "0002", credentialCiphertext: encryptCredential(SECRETS.gitlabB, gitlabCredentialAad(A, instance!.id, u.memberB)) as never },
    ]);
    await db.insert(notifications).values([
      { companyId: A, userId: u.memberA, kind: "agent_paused", title: "For member A" },
      { companyId: A, userId: u.memberB, kind: "agent_paused", title: "For member B" },
      { companyId: B, userId: u.ownerB, kind: "agent_paused", title: "For Beta owner" },
    ]);
    await recordAuditEvent(db, { companyId: A, actorType: "user", actorUserId: u.owner, action: "member.role_changed" });
  }, 180_000);

  afterAll(async () => {
    delete process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  it("keeps people out of another company entirely", async () => {
    for (const path of [`/issues/${i1}`, `/projects/${p1}`, `/integrations/${ids.planeP1}`]) {
      expect([403, 404], path).toContain((await get("ownerB", path)).status);
    }
    for (const path of [`/companies/${A}/issues`, `/companies/${A}/projects`, `/companies/${A}/integrations`, `/companies/${A}/me/notifications`,
      `/companies/${A}/audit-logs`, `/companies/${A}/gitlab/me`, `/companies/${A}/user-budgets`, `/companies/${A}/integrations/dead-letters`]) {
      expect([403, 404], path).toContain((await get("ownerB", path)).status);
    }
    expect([403, 404]).toContain((await get("memberA", `/issues/${iB}`)).status);
    expect([403, 404]).toContain((await get("memberA", `/integrations/${ids.planeB}`)).status);
  });

  it("hides other projects' tasks, projects and integrations with 404 inside the company", async () => {
    expect((await get("memberA", `/issues/${i1}`)).status).toBe(200);
    expect((await get("memberA", `/issues/${i2}`)).status).toBe(404);
    expect((await get("memberA", `/projects/${p2}`)).status).toBe(404);
    expect((await get("memberA", `/integrations/${ids.zammadP2}`)).status).toBe(404);
    expect((await get("memberB", `/issues/${i1}`)).status).toBe(404);
    expect((await get("memberB", `/integrations/${ids.planeP1}`)).status).toBe(404);

    const issueList = await get("memberA", `/companies/${A}/issues`);
    const issueIds = (issueList.body as Array<{ id: string }>).map((issue) => issue.id);
    expect(issueIds).toContain(i1);
    expect(issueIds).not.toContain(i2);
    const projectList = await get("memberA", `/companies/${A}/projects`);
    expect((projectList.body as Array<{ id: string }>).map((project) => project.id)).toEqual([p1]);
    const integrationList = await get("memberA", `/companies/${A}/integrations`);
    expect(integrationList.body.integrations.map((row: { id: string }) => row.id)).toEqual([ids.planeP1]);
    // A project viewer may not use the project's integration.
    expect((await get("viewer", `/integrations/${ids.planeP1}`)).status).toBe(404);
  });

  it("shows each person only their own notifications and GitLab credential", async () => {
    const notices = await get("memberA", `/companies/${A}/me/notifications`);
    expect(notices.body.notifications.map((row: { title: string }) => row.title)).toEqual(["For member A"]);
    const gitlab = await get("memberA", `/companies/${A}/gitlab/me`);
    expect(gitlab.status).toBe(200);
    expect(JSON.stringify(gitlab.body)).toContain("0001");
    expect(JSON.stringify(gitlab.body)).not.toContain("0002");
  });

  it("keeps governance pages for owners and admins", async () => {
    expect([403, 404]).toContain((await get("memberA", `/companies/${A}/audit-logs`)).status);
    expect([403, 404]).toContain((await get("viewer", `/companies/${A}/user-budgets`)).status);
    expect((await get("memberA", `/companies/${A}/integrations/dead-letters`)).body.items).toEqual([]);
    expect((await get("owner", `/companies/${A}/audit-logs`)).status).toBe(200);
  });

  it("refuses writes from a project viewer", async () => {
    const res = await request(await app("viewer")).patch(`/api/issues/${i1}`).send({ title: "Viewer edit" });
    expect([403, 404]).toContain(res.status);
  });

  it("never returns a stored secret in any response", async () => {
    for (const key of Object.keys(u) as Array<keyof typeof u>) {
      await get(key, `/companies/${companyOf(key)}/integrations`);
      await get(key, `/companies/${companyOf(key)}/gitlab/me`);
    }
    await get("owner", `/integrations/${ids.planeP1}`);
    await get("owner", `/integrations/${ids.zammadP2}`);
    await get("owner", `/companies/${A}/audit-logs`);
    const all = bodies.join("\n");
    expect(bodies.length).toBeGreaterThan(30);
    for (const [name, secret] of Object.entries(SECRETS)) expect(all.includes(secret), name).toBe(false);
  });
});
