/**
 * Phase 4: per-person GitLab tokens and agents acting for a person, through the real
 * routes, services and a migrated Postgres. GitLab itself is a scripted fake.
 */

import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  auditLogs,
  authUsers,
  companies,
  companyMemberships,
  costEvents,
  createDb,
  gitlabProjectLinks,
  gitlabWebhookDeliveries,
  heartbeatRuns,
  issues,
  principalPermissionGrants,
  projectAccessMembers,
  projects,
  runIdentityContexts,
  userGitlabCredentials,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { grantsForHumanRole } from "../services/company-member-roles.js";
import type { FetchLike } from "../services/gitlab/gitlab-api.js";
import { signGitlabWebhook } from "../services/gitlab/gitlab-webhooks.js";
import { GITLAB_GIT_TOKEN_ENV_KEY, resolveGitlabRemoteAuth } from "../services/gitlab/gitlab-git-auth.js";
import { decideActingUserAccess, assertActingUserAccessForRun } from "../services/heartbeat/acting-user-access.js";
import { stopWorkForRevokedUser } from "../services/acting-user-revocation.js";
import { createRunSecretRedactionRegistry } from "../services/run-secret-redaction.js";
import { authorizationService } from "../services/authorization.js";
import { decryptCredential } from "../secrets/credential-envelope.js";
import { gitlabWebhookSecretAad } from "../routes/gitlab.js";

vi.mock("../services/issue-assignment-wakeup.js", () => ({ queueIssueAssignmentWakeup: vi.fn() }));

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
type Db = ReturnType<typeof createDb>;
type Actor = Express.Request["actor"];

const GITLAB = "https://gitlab.example.test";
const TOKENS = {
  admin: "glpat-ADMINADMINADMINADMIN",
  alice: "glpat-ALICEALICEALICEALICE",
  aliceNoAccess: "glpat-ALICENOACCESSXXXXXX",
  bob: "glpat-BOBBOBBOBBOBBOBBOBBO",
  expired: "glpat-EXPIREDEXPIREDEXPIRE",
};
// GitLab user id and access level per GitLab project, for each token.
const FAKE: Record<string, { id: number; username: string; expires?: string; access: Record<number, number> }> = {
  [TOKENS.admin]: { id: 1, username: "root", access: { 101: 40, 202: 40 } },
  [TOKENS.alice]: { id: 2, username: "alice", access: { 101: 30 } },
  [TOKENS.aliceNoAccess]: { id: 2, username: "alice", access: {} },
  [TOKENS.bob]: { id: 3, username: "bob", access: { 202: 30 } },
  [TOKENS.expired]: { id: 2, username: "alice", expires: "2001-01-01", access: { 101: 30 } },
};
const hooks: Array<{ project: number; body: Record<string, unknown> }> = [];

const fakeGitlab: FetchLike = async (input, init = {}) => {
  const url = new URL(input);
  const token = new Headers(init.headers).get("PRIVATE-TOKEN") ?? "";
  const who = FAKE[token];
  const json = (status: number, body?: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status });
  if (!who) return json(401, { message: "401 Unauthorized" });
  const path = url.pathname.replace(/^\/api\/v4/, "");
  if (path === "/user") return json(200, { id: who.id, username: who.username, state: "active", bot: false });
  if (path === "/personal_access_tokens/self") return json(200, { scopes: ["api"], active: true, revoked: false, expires_at: who.expires ?? "2099-12-31" });
  let match = /^\/projects\/(\d+)\/members\/all\/(\d+)$/.exec(path);
  if (match) {
    const level = Number(match[2]) === who.id ? who.access[Number(match[1])] : undefined;
    return level ? json(200, { id: who.id, access_level: level }) : json(404);
  }
  match = /^\/projects\/(\d+)\/hooks$/.exec(path);
  if (match && init.method === "POST") {
    if ((who.access[Number(match[1])] ?? 0) < 40) return json(403);
    hooks.push({ project: Number(match[1]), body: JSON.parse(String(init.body)) });
    return json(201, { id: hooks.length });
  }
  match = /^\/projects\/(\d+)$/.exec(path);
  if (match && who.access[Number(match[1])]) {
    const id = Number(match[1]);
    return json(200, { id, path_with_namespace: `group/p${id}`, web_url: `${GITLAB}/group/p${id}`, http_url_to_repo: `${GITLAB}/group/p${id}.git`, default_branch: "main" });
  }
  return json(404);
};

describeEmbeddedPostgres("GitLab per-person tokens and acting agents", { concurrent: false }, () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const companyId = randomUUID();
  const users = { admin: `admin-${randomUUID()}`, alice: `alice-${randomUUID()}`, bob: `bob-${randomUUID()}` };
  const roles = { admin: "owner", alice: "project_member", bob: "project_member" } as const;
  const p1 = randomUUID();
  const p2 = randomUUID();
  const agentAlice = randomUUID();
  const agentBob = randomUUID();
  const agentAdmin = randomUUID();
  let instanceId = "";
  let linkP1 = "";

  function actor(key: keyof typeof users): Actor {
    return {
      type: "board", userId: users[key], source: "session", isInstanceAdmin: false,
      companyIds: [companyId], memberships: [{ companyId, membershipRole: roles[key], status: "active" }],
    };
  }

  async function app(key: keyof typeof users | null) {
    const [{ gitlabRoutes }, { agentActingUserRoutes }, { userBudgetRoutes }, { issueRoutes }, { errorHandler }] = await Promise.all([
      import("../routes/gitlab.js"), import("../routes/agent-acting-user.js"), import("../routes/user-budgets.js"),
      import("../routes/issues.js"), import("../middleware/index.js"),
    ]);
    const server = express();
    server.use(express.json({ verify: (req, _res, buf) => { (req as unknown as { rawBody: Buffer }).rawBody = buf; } }));
    server.use((req, _res, next) => {
      req.actor = key ? actor(key) : { type: "none", source: "none" };
      next();
    });
    server.use("/api", gitlabRoutes(db, { publicBaseUrl: "https://paperclip.example.test", fetchImpl: fakeGitlab }));
    server.use("/api", agentActingUserRoutes(db));
    server.use("/api", userBudgetRoutes(db));
    server.use("/api", issueRoutes(db, {} as never));
    server.use(errorHandler);
    return server;
  }

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-mt-gitlab-");
    db = createDb(tempDb.connectionString);
    await Promise.all([import("../routes/gitlab.js"), import("../routes/issues.js")]);
    const now = new Date();
    await db.insert(companies).values({ id: companyId, name: "GitLab Co", issuePrefix: `G${companyId.slice(0, 5).toUpperCase()}` } as typeof companies.$inferInsert);
    await db.insert(authUsers).values(Object.entries(users).map(([key, id]) => ({ id, name: key, email: `${key}@example.test`, createdAt: now, updatedAt: now })));
    await db.insert(companyMemberships).values(Object.entries(users).map(([key, id]) => ({
      companyId, principalType: "user", principalId: id, status: "active", membershipRole: roles[key as keyof typeof users],
    })));
    await db.insert(principalPermissionGrants).values(grantsForHumanRole("owner").map((grant) => ({
      companyId, principalType: "user", principalId: users.admin, permissionKey: grant.permissionKey,
    })));
    await db.insert(projects).values([
      { id: p1, companyId, name: "P1", status: "planned" },
      { id: p2, companyId, name: "P2", status: "planned" },
    ] as Array<typeof projects.$inferInsert>);
    await db.insert(projectAccessMembers).values([
      { companyId, projectId: p1, subjectType: "user", subjectId: users.alice, role: "developer" },
      { companyId, projectId: p2, subjectType: "user", subjectId: users.bob, role: "developer" },
      { companyId, projectId: p1, subjectType: "agent", subjectId: agentAlice },
      { companyId, projectId: p2, subjectType: "agent", subjectId: agentBob },
    ]);
    await db.insert(agents).values([
      { id: agentAlice, companyId, name: "Alice's agent", actingUserId: users.alice },
      { id: agentBob, companyId, name: "Bob's agent", actingUserId: users.bob },
      { id: agentAdmin, companyId, name: "Admin's agent", createdByUserId: users.admin },
    ] as Array<typeof agents.$inferInsert>);
  }, 180_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  const allTokens = Object.values(TOKENS);
  const expectNoToken = (value: unknown) => {
    const text = JSON.stringify(value);
    for (const token of allTokens) expect(text).not.toContain(token);
  };

  it("connects an instance with the admin's own validated token and never returns it", async () => {
    const res = await request(await app("admin")).post(`/api/companies/${companyId}/gitlab/instances`)
      .send({ baseUrl: `${GITLAB}/`, label: "Corp GitLab", token: TOKENS.admin });
    expect(res.status).toBe(201);
    expect(res.body.credential).toMatchObject({ tokenLast4: TOKENS.admin.slice(-4), gitlabUsername: "root", status: "active" });
    expectNoToken(res.body);
    instanceId = res.body.instance.id;
    const [row] = await db.select().from(userGitlabCredentials).where(eq(userGitlabCredentials.userId, users.admin));
    expect(JSON.stringify(row?.credentialCiphertext)).not.toContain(TOKENS.admin);

    expect((await request(await app("alice")).post(`/api/companies/${companyId}/gitlab/instances`)
      .send({ baseUrl: "https://other.example.test", token: TOKENS.alice })).status).toBe(403);
  });

  it("links GitLab projects with a signed webhook, using the linker's own token", async () => {
    const link1 = await request(await app("admin")).post(`/api/projects/${p1}/gitlab-links`).send({ gitlabInstanceId: instanceId, gitlabProjectId: 101 });
    expect(link1.status).toBe(201);
    expect(link1.body.webhook).toEqual({ created: true });
    linkP1 = link1.body.link.id;
    expect(hooks[0]?.body).toMatchObject({ url: `https://paperclip.example.test/api/gitlab/webhooks/${linkP1}`, push_events: true });
    expect(String(hooks[0]?.body.signing_token)).toMatch(/^whsec_/);
    expectNoToken(link1.body);
    expect(JSON.stringify(link1.body)).not.toContain(String(hooks[0]?.body.signing_token));
    expect((await request(await app("admin")).post(`/api/projects/${p2}/gitlab-links`).send({ gitlabInstanceId: instanceId, gitlabProjectId: 202 })).status).toBe(201);
    // A project member without the project admin role cannot link repositories.
    expect((await request(await app("alice")).post(`/api/projects/${p1}/gitlab-links`).send({ gitlabInstanceId: instanceId, gitlabProjectId: 101 })).status).toBe(403);
  });

  it("requires each member to connect their own token; GitLab access decides the projects, not whether the token is accepted", async () => {
    const before = await request(await app("alice")).get(`/api/companies/${companyId}/gitlab/me`);
    expect(before.body.instances[0]).toMatchObject({ required: true, credential: null });

    const aliceApp = await app("alice");
    const save = (token: string) => request(aliceApp).put(`/api/companies/${companyId}/gitlab/instances/${instanceId}/credential`).send({ token });
    // Since 2026-12-02 a valid token without access to a linked repository is accepted; it just
    // grants no GitLab projects (Alice keeps P1, which was granted in Paperclip).
    const noAccess = await save(TOKENS.aliceNoAccess);
    expect(noAccess.status).toBe(201);
    expect(noAccess.body.access).toMatchObject({ added: 0, removed: 0, status: "synced" });
    expect((await save(TOKENS.expired)).body).toMatchObject({ code: "gitlab_expired" });
    expect((await save("glpat-NOTAREALTOKENATALL")).body).toMatchObject({ code: "gitlab_invalid" });
    const ok = await save(TOKENS.alice);
    expect(ok.status).toBe(200);
    expect(ok.body.credential).toMatchObject({ tokenLast4: TOKENS.alice.slice(-4), status: "active", gitlabUsername: "alice" });
    expectNoToken(ok.body);

    const me = await request(aliceApp).get(`/api/companies/${companyId}/gitlab/me`);
    expect(me.body.instances[0]).toMatchObject({ required: true, needsReconnect: false });
    expectNoToken(me.body);
    // Bob's token reaches 202 (his project) but not 101; it is valid for him.
    expect((await request(await app("bob")).put(`/api/companies/${companyId}/gitlab/instances/${instanceId}/credential`).send({ token: TOKENS.bob })).status).toBe(201);

    const audit = await db.select().from(auditLogs).where(eq(auditLogs.companyId, companyId));
    // Expired and invalid tokens are refused (and audited); the no-access token is accepted.
    expect(audit.filter((row) => row.action === "credential.invalid").length).toBe(2);
    expectNoToken(audit);
  });

  it("gives an agent only its acting person's GitLab token, never a fallback", async () => {
    const remote = `${GITLAB}/group/p101.git`;
    const forAlice = await resolveGitlabRemoteAuth(db, companyId, remote, { agentId: agentAlice });
    expect(forAlice).toMatchObject({ matched: true, actingUserId: users.alice, hasToken: true });
    expect(forAlice.matched && forAlice.invocation.env[GITLAB_GIT_TOKEN_ENV_KEY]).toBe(TOKENS.alice);

    // The task's responsible person wins over the agent's default.
    const forBob = await resolveGitlabRemoteAuth(db, companyId, remote, { agentId: agentAlice, responsibleUserId: users.bob });
    expect(forBob.matched && forBob.invocation.env[GITLAB_GIT_TOKEN_ENV_KEY]).toBe(TOKENS.bob);

    // The admin's agent defaults to its creator.
    const forAdmin = await resolveGitlabRemoteAuth(db, companyId, remote, { agentId: agentAdmin });
    expect(forAdmin.matched && forAdmin.invocation.env[GITLAB_GIT_TOKEN_ENV_KEY]).toBe(TOKENS.admin);

    // Without a usable credential there is no token at all, not the admin's.
    const stranger = await resolveGitlabRemoteAuth(db, companyId, remote, { responsibleUserId: `ghost-${randomUUID()}` });
    expect(stranger).toMatchObject({ matched: true, hasToken: false });
    expect(stranger.matched && stranger.invocation.env[GITLAB_GIT_TOKEN_ENV_KEY]).toBe("");
    expect(stranger.matched && stranger.invocation.configArgs).toContain("credential.helper=");

    // Other hosts are untouched by the GitLab path.
    expect(await resolveGitlabRemoteAuth(db, companyId, "https://github.com/org/repo.git", { agentId: agentAlice })).toEqual({ matched: false });
  });

  it("never hands the company-default person's token to a run that merely fell back to them", async () => {
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: agentBob } as typeof heartbeatRuns.$inferInsert).returning();
    const [identity] = await db.insert(runIdentityContexts).values({
      companyId, runId: run!.id, revision: 1, responsibleUserId: users.admin, cause: "company_default", correlationId: randomUUID(),
    }).returning();
    await db.update(heartbeatRuns).set({ activeIdentityContextId: identity!.id }).where(eq(heartbeatRuns.id, run!.id));
    const auth = await resolveGitlabRemoteAuth(db, companyId, `${GITLAB}/group/p202.git`, {
      agentId: agentBob, responsibleUserId: users.admin, heartbeatRunId: run!.id,
    });
    // Bob's agent acts for Bob, not for the company default (the admin).
    expect(auth).toMatchObject({ matched: true, actingUserId: users.bob, hasToken: true });
    expect(auth.matched && auth.invocation.env[GITLAB_GIT_TOKEN_ENV_KEY]).toBe(TOKENS.bob);
  });

  it("redacts a handed-out token from that run's transcripts", async () => {
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: agentAlice } as typeof heartbeatRuns.$inferInsert).returning();
    const auth = await resolveGitlabRemoteAuth(db, companyId, `${GITLAB}/group/p101.git`, { agentId: agentAlice, heartbeatRunId: run!.id });
    expect(auth).toMatchObject({ hasToken: true });
    const redacted = await createRunSecretRedactionRegistry(db).redactForRun(companyId, run!.id, {
      log: `git push https://paperclip:${TOKENS.alice}@gitlab.example.test failed`,
    });
    expect(JSON.stringify(redacted)).not.toContain(TOKENS.alice);
  });

  it("stops a run at start when its acting person lost access, credentials or budget", async () => {
    expect(await decideActingUserAccess(db, { companyId, actingUserId: users.alice, projectId: p1 })).toMatchObject({ ok: true });
    expect(await decideActingUserAccess(db, { companyId, actingUserId: users.alice, projectId: p2 }))
      .toMatchObject({ ok: false, reason: "acting_user_no_project_access" });
    expect(await decideActingUserAccess(db, { companyId, actingUserId: null, projectId: p1 }))
      .toMatchObject({ ok: false, reason: "acting_user_required" });

    // A revoked GitLab token stops work until the person reconnects.
    await db.update(userGitlabCredentials).set({ status: "revoked" }).where(eq(userGitlabCredentials.userId, users.bob));
    expect(await decideActingUserAccess(db, { companyId, actingUserId: users.bob, projectId: p2 }))
      .toMatchObject({ ok: false, reason: "gitlab_credential_unusable" });
    await db.update(userGitlabCredentials).set({ status: "active" }).where(eq(userGitlabCredentials.userId, users.bob));

    // A monthly spend limit refuses new work once reached.
    const setLimit = await request(await app("admin")).put(`/api/companies/${companyId}/user-budgets/${users.alice}`).send({ monthlyCents: 100 });
    expect(setLimit.status).toBe(200);
    await db.insert(costEvents).values({
      companyId, agentId: agentAlice, responsibleUserId: users.alice, provider: "test", model: "m", costCents: 150, occurredAt: new Date(),
    } as typeof costEvents.$inferInsert);
    expect(await decideActingUserAccess(db, { companyId, actingUserId: users.alice, projectId: p1 }))
      .toMatchObject({ ok: false, reason: "acting_user_budget_exceeded" });
    await expect(assertActingUserAccessForRun(db, { companyId, agentId: agentAlice, agentActingUserId: users.alice, responsibleUserId: null, projectId: p1 }))
      .rejects.toThrow(/monthly spend limit/);
    const mine = await request(await app("alice")).get(`/api/companies/${companyId}/user-budgets/me`);
    expect(mine.body.budget).toMatchObject({ monthlyCents: 100, spentCents: 150, exceeded: true });
    expect((await request(await app("alice")).put(`/api/companies/${companyId}/user-budgets/${users.alice}`).send({ monthlyCents: 999999 })).status).toBe(403);
    expect((await request(await app("admin")).delete(`/api/companies/${companyId}/user-budgets/${users.alice}`)).status).toBe(200);
  });

  it("refuses checkout to an agent whose acting person cannot work on the project", async () => {
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, identifier: "GLB-1", title: "Task on P2", status: "todo", priority: "medium", projectId: p2 } as typeof issues.$inferInsert);
    const res = await request(await app("admin")).post(`/api/issues/${issueId}/checkout`).send({ agentId: agentAlice, expectedStatuses: ["todo"] });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: "acting_user_access_denied", reason: "acting_user_no_project_access" });
  });

  it("hides other projects' agents from project-scoped people and lets owners choose an agent's person", async () => {
    const authz = authorizationService(db);
    const read = (who: keyof typeof users, agentId: string) => authz.can(actor(who), "agent:read", { type: "agent", companyId, agentId });
    expect((await read("alice", agentAlice)).allowed).toBe(true);
    expect(await read("alice", agentBob)).toMatchObject({ allowed: false, hide: true });
    expect(await read("alice", agentAdmin)).toMatchObject({ allowed: false, hide: true });
    expect((await read("admin", agentBob)).allowed).toBe(true);

    expect((await request(await app("alice")).get(`/api/agents/${agentBob}/acting-user`)).status).toBe(404);
    const set = await request(await app("admin")).put(`/api/agents/${agentAdmin}/acting-user`).send({ userId: users.alice });
    expect(set.status).toBe(200);
    expect(set.body).toEqual({ actingUserId: users.alice, effectiveActingUserId: users.alice });
    expect((await request(await app("admin")).put(`/api/agents/${agentAdmin}/acting-user`).send({ userId: `nobody-${randomUUID()}` })).status).toBe(422);
    expect((await request(await app("alice")).put(`/api/agents/${agentAlice}/acting-user`).send({ userId: users.bob })).status).toBe(403);
  });

  it("verifies webhooks, deduplicates deliveries and rejects forgeries", async () => {
    const [link] = await db.select().from(gitlabProjectLinks).where(eq(gitlabProjectLinks.id, linkP1));
    const secrets = JSON.parse(decryptCredential(link!.webhookSecretCiphertext, gitlabWebhookSecretAad(companyId, linkP1))) as { signingKey: string; secretToken: string };
    const body = JSON.stringify({ object_kind: "push", ref: "refs/heads/main", after: "abc123", commits: [{}, {}] });
    const ts = String(Math.floor(Date.now() / 1000));
    const send = async (headers: Record<string, string>) => request(await app(null)).post(`/api/gitlab/webhooks/${linkP1}`)
      .set("content-type", "application/json").set(headers).send(body);
    const signed = { "webhook-id": "msg_1", "webhook-timestamp": ts, "webhook-signature": signGitlabWebhook(secrets.signingKey, "msg_1", ts, body), "x-gitlab-event": "Push Hook" };

    expect((await send(signed)).status).toBe(202);
    expect((await send(signed)).body).toEqual({ ok: true, duplicate: true });
    expect((await send({ ...signed, "webhook-signature": "v1,Zm9yZ2VkZm9yZ2Vk" })).status).toBe(401);
    expect((await send({ "x-gitlab-token": secrets.secretToken, "idempotency-key": "k1", "x-gitlab-event": "Push Hook" })).status).toBe(401);
    expect((await request(await app(null)).post(`/api/gitlab/webhooks/${randomUUID()}`).send({})).status).toBe(401);

    const deliveries = await db.select().from(gitlabWebhookDeliveries).where(eq(gitlabWebhookDeliveries.linkId, linkP1));
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({ eventName: "Push Hook", verifiedBy: "signature", summary: { ref: "refs/heads/main", commits: 2 } });
    const rejected = await db.select().from(auditLogs).where(and(eq(auditLogs.companyId, companyId), eq(auditLogs.action, "integration.webhook_rejected")));
    expect(rejected.length).toBeGreaterThanOrEqual(2);
  });

  it("stops a removed person's work at once and at every later run start", async () => {
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: agentBob, status: "queued", responsibleUserId: users.bob } as typeof heartbeatRuns.$inferInsert).returning();
    await db.update(companyMemberships).set({ status: "archived" })
      .where(and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalId, users.bob)));
    const cancelled: string[] = [];
    const paused: string[] = [];
    const result = await stopWorkForRevokedUser(db, { companyId, userId: users.bob, reason: "member_removed" }, {
      cancelRun: async (runId) => { cancelled.push(runId); },
      pauseAgent: async (agentId) => { paused.push(agentId); },
    });
    expect(result.cancelledRunIds).toContain(run!.id);
    expect(paused).toEqual([agentBob]);
    expect(await decideActingUserAccess(db, { companyId, actingUserId: users.bob, projectId: p2 }))
      .toMatchObject({ ok: false, reason: "acting_user_not_member" });
  });
});
