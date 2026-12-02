/**
 * GitLab-synced project access, with the example of 2026-12-02: manager A has 10 GitLab
 * projects (1–9 and 0); R can open 1, 2, 3, 5, 7; S can open 2, 3, 6; Z can open 1, 8, 9;
 * nobody but A can open 0. Each person's own token decides what they see in Paperclip, and A
 * can change access from Paperclip (which also changes it in GitLab).
 */
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { authUsers, companies, companyMemberships, createDb, gitlabAccessExclusions, gitlabInstances, principalPermissionGrants, projectAccessMembers, projects } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { grantsForHumanRole } from "../services/company-member-roles.js";
import { gitlabAccessSyncWorker, projectRoleForGitlabLevel } from "../services/gitlab/gitlab-access-sync.js";
import type { FetchLike } from "../services/gitlab/gitlab-api.js";

vi.mock("../services/issue-assignment-wakeup.js", () => ({ queueIssueAssignmentWakeup: vi.fn() }));

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
type Db = ReturnType<typeof createDb>;
type Actor = Express.Request["actor"];

describe("GitLab level to project role", () => {
  it("maps Maintainer/Owner to project admin, Developer to developer, lower levels to viewer", () => {
    expect([50, 40, 30, 25, 20, 15, 10, 5, 0, null].map((level) => projectRoleForGitlabLevel(level))).toEqual([
      "project_admin", "project_admin", "developer", "viewer", "viewer", "viewer", "viewer", null, null, null,
    ]);
  });
});

// ── Fake GitLab ───────────────────────────────────────────────────────────────
const GITLAB = "https://gitlab.example.test";
const GL = { A: 1, R: 2, S: 3, Z: 4 } as const;
const TOKENS: Record<string, number> = { "glpat-AAAA-manager": GL.A, "glpat-RRRR-member1": GL.R, "glpat-SSSS-member2": GL.S, "glpat-ZZZZ-member3": GL.Z };
const NUMBER_TO_GITLAB_ID: Record<string, number> = { "1": 101, "2": 102, "3": 103, "4": 104, "5": 105, "6": 106, "7": 107, "8": 108, "9": 109, "0": 110 };
/** direct[projectId][userId] = level; inherited[projectId][userId] = level from a group (cannot be removed per project). */
const direct: Record<number, Record<number, number>> = {};
const inherited: Record<number, Record<number, number>> = {};
function resetGitlab() {
  for (const id of Object.values(NUMBER_TO_GITLAB_ID)) { direct[id] = { [GL.A]: 50 }; inherited[id] = {}; }
  for (const n of ["1", "2", "3", "5"]) direct[NUMBER_TO_GITLAB_ID[n]!]![GL.R] = 30;
  direct[NUMBER_TO_GITLAB_ID["7"]!]![GL.R] = 40; // R maintains project 7.
  for (const n of ["2", "6"]) direct[NUMBER_TO_GITLAB_ID[n]!]![GL.S] = 30;
  direct[NUMBER_TO_GITLAB_ID["3"]!]![GL.S] = 20; // S is a Reporter on 3.
  for (const n of ["8", "9"]) direct[NUMBER_TO_GITLAB_ID[n]!]![GL.Z] = 30;
  inherited[NUMBER_TO_GITLAB_ID["1"]!]![GL.Z] = 30; // Z reaches project 1 through a GitLab group.
}
const level = (projectId: number, userId: number) => Math.max(direct[projectId]?.[userId] ?? 0, inherited[projectId]?.[userId] ?? 0);
const gitlabCalls: Array<{ method: string; path: string }> = [];
const fakeGitlab: FetchLike = async (input, init = {}) => {
  const url = new URL(input);
  const method = init.method ?? "GET";
  const caller = TOKENS[new Headers(init.headers).get("PRIVATE-TOKEN") ?? ""];
  const json = (status: number, body?: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status });
  const path = url.pathname.replace(/^\/api\/v4/, "");
  gitlabCalls.push({ method, path });
  if (!caller) return json(401, { message: "401 Unauthorized" });
  if (path === "/user") return json(200, { id: caller, username: `user${caller}`, state: "active" });
  if (path === "/personal_access_tokens/self") return json(200, { scopes: ["api"], active: true, revoked: false, expires_at: "2099-12-31" });
  if (path === "/projects" && method === "GET") {
    const page = Number(url.searchParams.get("page") ?? 1);
    const mine = Object.keys(direct).map(Number).filter((id) => level(id, caller) >= 10).sort((a, b) => a - b);
    return json(200, page > 1 ? [] : mine.map((id) => ({ id, name: `Project ${id}`, path_with_namespace: `acme/p${id}`, web_url: `${GITLAB}/acme/p${id}`, http_url_to_repo: `${GITLAB}/acme/p${id}.git` })));
  }
  let match = /^\/projects\/(\d+)$/.exec(path);
  if (match) {
    const id = Number(match[1]);
    return level(id, caller) >= 10 ? json(200, { id, name: `Project ${id}`, path_with_namespace: `acme/p${id}`, web_url: `${GITLAB}/acme/p${id}`, http_url_to_repo: `${GITLAB}/acme/p${id}.git`, default_branch: "main" }) : json(404);
  }
  match = /^\/projects\/(\d+)\/members\/all\/(\d+)$/.exec(path);
  if (match) {
    const id = Number(match[1]); const user = Number(match[2]);
    if (level(id, caller) < 10) return json(404);
    return level(id, user) >= 10 ? json(200, { id: user, access_level: level(id, user) }) : json(404);
  }
  match = /^\/projects\/(\d+)\/members(?:\/(\d+))?$/.exec(path);
  if (match) {
    const id = Number(match[1]);
    if (level(id, caller) < 40) return json(403, { message: "403 Forbidden" });
    const body = init.body ? JSON.parse(String(init.body)) : {};
    if (method === "POST") {
      if (direct[id]![body.user_id] !== undefined) return json(409, { message: "Member already exists" });
      direct[id]![body.user_id] = body.access_level;
      return json(201, { id: body.user_id, access_level: body.access_level });
    }
    const user = Number(match[2]);
    if (method === "PUT") {
      if (direct[id]![user] === undefined) return json(404);
      direct[id]![user] = body.access_level;
      return json(200, { id: user, access_level: body.access_level });
    }
    if (method === "DELETE") {
      if (direct[id]![user] === undefined) return json(404);
      delete direct[id]![user];
      return new Response(null, { status: 204 });
    }
  }
  if (/^\/projects\/\d+\/hooks$/.test(path) && method === "POST") return json(201, { id: 1 });
  return json(404);
};

describeEmbeddedPostgres("GitLab-synced project access (manager A, team R/S/Z)", { concurrent: false }, () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const companyId = randomUUID();
  const u = { A: `a-${randomUUID()}`, R: `r-${randomUUID()}`, S: `s-${randomUUID()}`, Z: `z-${randomUUID()}` };
  const roles = { A: "owner", R: "project_member", S: "project_member", Z: "project_member" } as const;
  let instanceId = "";
  const projectByNumber: Record<string, string> = {};

  function actor(key: keyof typeof u): Actor {
    return { type: "board", userId: u[key], source: "session", isInstanceAdmin: false, companyIds: [companyId], memberships: [{ companyId, membershipRole: roles[key], status: "active" }] };
  }
  async function app(key: keyof typeof u) {
    const [{ gitlabRoutes }, { projectRoutes }, { errorHandler }] = await Promise.all([
      import("../routes/gitlab.js"), import("../routes/projects.js"), import("../middleware/index.js"),
    ]);
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => { req.actor = actor(key); next(); });
    server.use("/api", gitlabRoutes(db, { publicBaseUrl: "https://paperclip.example.test", fetchImpl: fakeGitlab }));
    server.use("/api", projectRoutes(db, { gitlabFetch: fakeGitlab }));
    server.use(errorHandler);
    return server;
  }
  async function visibleNumbers(key: keyof typeof u) {
    const res = await request(await app(key)).get(`/api/companies/${companyId}/projects`);
    const ids = new Set((res.body as Array<{ id: string }>).map((row) => row.id));
    return Object.entries(projectByNumber).filter(([, id]) => ids.has(id)).map(([n]) => n).sort();
  }
  async function roleOf(key: keyof typeof u, n: string) {
    const [row] = await db.select().from(projectAccessMembers).where(and(eq(projectAccessMembers.projectId, projectByNumber[n]!), eq(projectAccessMembers.subjectId, u[key])));
    return row ? `${row.role}/${row.source}` : null;
  }
  const saveToken = async (key: keyof typeof u, token: string) =>
    request(await app(key)).put(`/api/companies/${companyId}/gitlab/instances/${instanceId}/credential`).send({ token });

  beforeAll(async () => {
    process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce";
    resetGitlab();
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-gitlab-access-sync-");
    db = createDb(tempDb.connectionString);
    await Promise.all([import("../routes/gitlab.js"), import("../routes/projects.js")]);
    const now = new Date();
    await db.insert(companies).values({ id: companyId, name: "Team Co", issuePrefix: `T${companyId.slice(0, 5).toUpperCase()}` } as typeof companies.$inferInsert);
    await db.insert(authUsers).values(Object.entries(u).map(([key, id]) => ({ id, name: key, email: `${key.toLowerCase()}@example.test`, createdAt: now, updatedAt: now })));
    await db.insert(companyMemberships).values(Object.entries(u).map(([key, id]) => ({
      companyId, principalType: "user", principalId: id, status: "active", membershipRole: roles[key as keyof typeof u],
    })));
    await db.insert(principalPermissionGrants).values(grantsForHumanRole("owner").map((grant) => ({
      companyId, principalType: "user", principalId: u.A, permissionKey: grant.permissionKey,
    })));
  }, 180_000);

  afterAll(async () => {
    delete process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  it("lets manager A connect GitLab and import all 10 projects", async () => {
    const connect = await request(await app("A")).post(`/api/companies/${companyId}/gitlab/instances`).send({ baseUrl: GITLAB, label: "GitLab", token: "glpat-AAAA-manager" });
    expect(connect.status).toBe(201);
    instanceId = connect.body.instance.id;
    const list = await request(await app("A")).get(`/api/companies/${companyId}/gitlab/instances/${instanceId}/importable-projects`);
    expect(list.body.projects).toHaveLength(10);
    const imported = await request(await app("A")).post(`/api/companies/${companyId}/gitlab/instances/${instanceId}/import`)
      .send({ gitlabProjectIds: Object.values(NUMBER_TO_GITLAB_ID) });
    expect(imported.status).toBe(201);
    expect(imported.body.imported).toHaveLength(10);
    for (const [n, gid] of Object.entries(NUMBER_TO_GITLAB_ID)) {
      projectByNumber[n] = imported.body.imported.find((row: { gitlabProjectId: number }) => row.gitlabProjectId === gid).projectId;
    }
    const again = await request(await app("A")).post(`/api/companies/${companyId}/gitlab/instances/${instanceId}/import`).send({ gitlabProjectIds: [101] });
    expect(again.body.skipped).toEqual([{ gitlabProjectId: 101, reason: "already_linked" }]);
    // Team members have no token yet: they see nothing.
    expect(await visibleNumbers("R")).toEqual([]);
  });

  it("gives R, S and Z exactly their GitLab projects when they save their own tokens", async () => {
    expect((await saveToken("R", "glpat-RRRR-member1")).body.access).toMatchObject({ added: 5, status: "synced" });
    await saveToken("S", "glpat-SSSS-member2");
    await saveToken("Z", "glpat-ZZZZ-member3");
    expect(await visibleNumbers("R")).toEqual(["1", "2", "3", "5", "7"]);
    expect(await visibleNumbers("S")).toEqual(["2", "3", "6"]);
    expect(await visibleNumbers("Z")).toEqual(["1", "8", "9"]);
    // Roles follow the GitLab level.
    expect(await roleOf("R", "7")).toBe("project_admin/gitlab");
    expect(await roleOf("R", "1")).toBe("developer/gitlab");
    expect(await roleOf("S", "3")).toBe("viewer/gitlab");
    // Nobody but A has project 0.
    expect(await db.select().from(projectAccessMembers).where(and(eq(projectAccessMembers.projectId, projectByNumber["0"]!), eq(projectAccessMembers.subjectType, "user")))
      .then((rows) => rows.map((row) => row.subjectId).sort())).toEqual([u.A]);
  });

  it("lets A give S project 9 from Paperclip, which also adds S in GitLab", async () => {
    const res = await request(await app("A")).post(`/api/projects/${projectByNumber["9"]}/access-members`).send({ subjectType: "user", subjectId: u.S, role: "developer" });
    expect(res.status).toBe(201);
    expect(direct[109]![GL.S]).toBe(30);
    expect(await roleOf("S", "9")).toBe("developer/manual");
    expect(await visibleNumbers("S")).toEqual(["2", "3", "6", "9"]);
  });

  it("refuses to add someone in GitLab before they connect GitLab, unless A chooses Paperclip only", async () => {
    const otherUser = `o-${randomUUID()}`;
    const now = new Date();
    await db.insert(authUsers).values({ id: otherUser, name: "O", email: "o@example.test", createdAt: now, updatedAt: now });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: otherUser, status: "active", membershipRole: "project_member" });
    const refused = await request(await app("A")).post(`/api/projects/${projectByNumber["4"]}/access-members`).send({ subjectType: "user", subjectId: otherUser, role: "viewer" });
    expect(refused.status).toBe(422);
    expect(refused.body.code).toBe("gitlab_target_not_connected");
    const paperclipOnly = await request(await app("A")).post(`/api/projects/${projectByNumber["4"]}/access-members`)
      .send({ subjectType: "user", subjectId: otherUser, role: "viewer", syncGitlab: false });
    expect(paperclipOnly.status).toBe(201);
  });

  it("removes R from project 5 in GitLab too, and the sync does not give it back", async () => {
    const [member] = await db.select().from(projectAccessMembers).where(and(eq(projectAccessMembers.projectId, projectByNumber["5"]!), eq(projectAccessMembers.subjectId, u.R)));
    const res = await request(await app("A")).delete(`/api/projects/${projectByNumber["5"]}/access-members/${member!.id}`);
    expect(res.status).toBe(200);
    expect(direct[105]![GL.R]).toBeUndefined();
    await request(await app("A")).post(`/api/companies/${companyId}/gitlab/instances/${instanceId}/access-sync`);
    expect(await visibleNumbers("R")).toEqual(["1", "2", "3", "7"]);
  });

  it("keeps group access out once A removes the person in Paperclip", async () => {
    const [member] = await db.select().from(projectAccessMembers).where(and(eq(projectAccessMembers.projectId, projectByNumber["1"]!), eq(projectAccessMembers.subjectId, u.Z)));
    const res = await request(await app("A")).delete(`/api/projects/${projectByNumber["1"]}/access-members/${member!.id}`);
    expect(res.status).toBe(200);
    expect(res.body.gitlabWarnings?.[0]).toMatch(/GitLab group/);
    expect(await db.select().from(gitlabAccessExclusions).where(eq(gitlabAccessExclusions.userId, u.Z))).toHaveLength(1);
    await request(await app("A")).post(`/api/companies/${companyId}/gitlab/instances/${instanceId}/access-sync`);
    expect(await visibleNumbers("Z")).toEqual(["8", "9"]);
  });

  it("follows GitLab on Sync now: removed access goes, manual grants stay", async () => {
    delete direct[108]![GL.Z]; // Z removed from project 8 in GitLab.
    direct[104]![GL.R] = 30;   // R added to project 4 in GitLab.
    const sync = await request(await app("A")).post(`/api/companies/${companyId}/gitlab/instances/${instanceId}/access-sync`);
    expect(sync.status).toBe(200);
    expect(await visibleNumbers("Z")).toEqual(["9"]);
    expect(await visibleNumbers("R")).toEqual(["1", "2", "3", "4", "7"]);
    // S's project 9 was granted by A in Paperclip: it stays even after S leaves it in GitLab.
    delete direct[109]![GL.S];
    await request(await app("A")).post(`/api/companies/${companyId}/gitlab/instances/${instanceId}/access-sync`);
    expect(await roleOf("S", "9")).toBe("developer/manual");
  });

  it("ends GitLab-given access when a person removes their token", async () => {
    const res = await request(await app("S")).delete(`/api/companies/${companyId}/gitlab/instances/${instanceId}/credential`);
    expect(res.status).toBe(200);
    await request(await app("A")).post(`/api/companies/${companyId}/gitlab/instances/${instanceId}/access-sync`);
    expect(await visibleNumbers("S")).toEqual(["9"]);
  });

  it("only lets integration managers import or sync", async () => {
    expect((await request(await app("R")).post(`/api/companies/${companyId}/gitlab/instances/${instanceId}/access-sync`)).status).toBe(403);
    expect((await request(await app("R")).get(`/api/companies/${companyId}/gitlab/instances/${instanceId}/importable-projects`)).status).toBe(403);
  });

  it("re-checks daily with a real deadline, not polling", async () => {
    const worker = gitlabAccessSyncWorker(db, { fetchImpl: fakeGitlab });
    await worker.run(new AbortController().signal);
    expect(await worker.hasPending()).toBe(false);
    const [instance] = await db.select().from(gitlabInstances).where(eq(gitlabInstances.id, instanceId));
    expect(worker.nextRunAt()).toBe(instance!.nextAccessSyncAt!.getTime());
    expect(instance!.nextAccessSyncAt!.getTime()).toBeGreaterThan(Date.now() + 23 * 3600_000);
    await db.update(gitlabInstances).set({ nextAccessSyncAt: new Date(Date.now() - 1000) }).where(eq(gitlabInstances.id, instanceId));
    expect(await worker.hasPending()).toBe(true);
  });

  it("never lists project 0 for anyone but A", async () => {
    for (const key of ["R", "S", "Z"] as const) expect(await visibleNumbers(key)).not.toContain("0");
    expect((await db.select().from(projects).where(eq(projects.companyId, companyId))).length).toBe(10);
  });
});
