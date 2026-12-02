/**
 * Phase 6: the integration framework and the Plane provider, through the real routes,
 * delivery worker and a migrated Postgres. Plane itself is a fetch mock (decision Q10).
 */

import { createHmac, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  auditLogs,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  integrationEvents,
  integrationLinks,
  integrations,
  issues,
  notifications,
  outboundMessages,
  projectAccessMembers,
  projects,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { normalizePlaneEvent, verifyPlaneSignature } from "../integrations/plane/plane-provider.js";
import { retryDelayMs } from "../integrations/integration-delivery.js";
import { htmlToText, textToHtml } from "../integrations/text-format.js";

vi.mock("../services/issue-assignment-wakeup.js", () => ({ queueIssueAssignmentWakeup: vi.fn() }));

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
type Db = ReturnType<typeof createDb>;
type Actor = Express.Request["actor"];

describe("Plane protocol helpers", () => {
  it("verifies the hex HMAC-SHA256 signature over the raw body", () => {
    const body = Buffer.from(JSON.stringify({ event: "workitem.created" }));
    const good = createHmac("sha256", "plane_wh_secret").update(body).digest("hex");
    expect(verifyPlaneSignature(body, good, "plane_wh_secret")).toBe(true);
    expect(verifyPlaneSignature(body, good.toUpperCase(), "plane_wh_secret")).toBe(true);
    expect(verifyPlaneSignature(body, good, "other_secret")).toBe(false);
    expect(verifyPlaneSignature(Buffer.from("{}"), good, "plane_wh_secret")).toBe(false);
    expect(verifyPlaneSignature(body, "zz", "plane_wh_secret")).toBe(false);
  });

  it("normalizes both event spellings Plane sends", () => {
    expect(normalizePlaneEvent("workitem.updated")).toBe("workitem.updated");
    expect(normalizePlaneEvent("WebhookScope.ScopeChoices.WORK_ITEM_UPDATED")).toBe("workitem.updated");
    expect(normalizePlaneEvent("WebhookScope.ScopeChoices.WORK_ITEM_COMMENT_CREATED")).toBe("workitem.comment.created");
  });

  it("converts between text and HTML without interpreting markup", () => {
    expect(textToHtml("Hello <b>\n\nSecond")).toBe("<p>Hello &lt;b&gt;</p><p>Second</p>");
    expect(htmlToText("<p>One &amp; two</p><script>alert(1)</script><p>Three<br>four</p>")).toBe("One & two\n\nThree\nfour");
  });

  it("backs off exponentially with jitter and a cap", () => {
    expect(retryDelayMs(1, () => 0.5)).toBe(30_000);
    expect(retryDelayMs(3, () => 0.5)).toBe(120_000);
    expect(retryDelayMs(30, () => 0.5)).toBe(6 * 60 * 60_000);
    expect(retryDelayMs(1, () => 0)).toBe(22_500);
  });
});

describeEmbeddedPostgres("integration framework with Plane", { concurrent: false }, () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const companyId = randomUUID();
  const otherCompanyId = randomUUID();
  const projectId = randomUUID();
  const otherProjectId = randomUUID();
  const planeProjectId = randomUUID();
  const webhookSecret = "plane_wh_test_secret";
  const apiKey = "plane_api_abcdefghijklmnop";
  const u = {
    owner: `owner-${randomUUID()}`,
    developer: `dev-${randomUUID()}`,
    viewer: `viewer-${randomUUID()}`,
    otherDeveloper: `dev2-${randomUUID()}`,
    outsider: `outsider-${randomUUID()}`,
  };
  const roles: Record<keyof typeof u, string> = {
    owner: "owner", developer: "project_member", viewer: "viewer", otherDeveloper: "project_member", outsider: "owner",
  };

  // ── Plane mock ──────────────────────────────────────────────────────────
  const calls: Array<{ method: string; path: string; body: unknown; apiKey: string | null }> = [];
  let failWith: number | null = null;
  let workItemCounter = 0;
  const planeFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const target = new URL(String(url));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: target.pathname, body, apiKey: new Headers(init?.headers).get("x-api-key") });
    const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
    if (failWith) return json(failWith, { detail: "nope" });
    const path = target.pathname;
    if (path === "/api/v2/users/me/") return json(200, { id: "plane-user", display_name: "Plane Bot" });
    if (path.endsWith(`/projects/${planeProjectId}/`) && method === "GET") return json(200, { id: planeProjectId, name: "Plane Project", identifier: "PL" });
    if (path.endsWith("/states/")) {
      return json(200, { data: [
        { id: "st-backlog", name: "Backlog", group: "backlog" },
        { id: "st-todo", name: "Todo", group: "unstarted" },
        { id: "st-started", name: "In Progress", group: "started" },
        { id: "st-done", name: "Done", group: "completed" },
        { id: "st-cancel", name: "Cancelled", group: "cancelled" },
      ] });
    }
    if (path.endsWith("/comments/") && method === "POST") return json(201, { id: `pc-${randomUUID()}`, comment_html: body.comment_html });
    if (path.endsWith("/work-items/") && method === "POST") {
      workItemCounter += 1;
      return json(201, { id: `wi-out-${workItemCounter}`, identifier: `PL-${100 + workItemCounter}`, updated_at: new Date().toISOString(), ...body });
    }
    if (/\/work-items\/[^/]+\/$/.test(path) && method === "PATCH") {
      const id = path.split("/").at(-2);
      return json(200, { id, identifier: "PL-1", updated_at: new Date(Date.now() + 1000).toISOString(), ...body });
    }
    return json(404, { detail: "not mocked" });
  });

  function actor(key: keyof typeof u): Actor {
    const company = key === "outsider" ? otherCompanyId : companyId;
    return {
      type: "board", userId: u[key], source: "session", isInstanceAdmin: false,
      companyIds: [company], memberships: [{ companyId: company, membershipRole: roles[key], status: "active" }],
    };
  }

  async function modules() {
    const [{ integrationRoutes }, { integrationDeliveryService }, { errorHandler }] = await Promise.all([
      import("../routes/integrations.js"),
      import("../integrations/integration-delivery.js"),
      import("../middleware/index.js"),
    ]);
    return { integrationRoutes, integrationDeliveryService, errorHandler };
  }

  let delivery!: import("../integrations/integration-delivery.js").IntegrationDeliveryService;

  async function app(key: keyof typeof u | null) {
    const { integrationRoutes, errorHandler } = await modules();
    const server = express();
    server.use(express.json({ verify: (req, _res, buf) => { (req as unknown as { rawBody: Buffer }).rawBody = buf; } }));
    server.use((req, _res, next) => {
      req.actor = key ? actor(key) : ({ type: "none", source: "none" } as unknown as Actor);
      next();
    });
    server.use("/api", integrationRoutes(db, { delivery, publicBaseUrl: "https://paperclip.example", fetchImpl: planeFetch as unknown as typeof fetch }));
    server.use(errorHandler);
    return server;
  }

  function signed(payload: Record<string, unknown>, secret = webhookSecret) {
    const raw = JSON.stringify(payload);
    return { raw, signature: createHmac("sha256", secret).update(raw).digest("hex") };
  }

  async function postWebhook(integrationId: string, payload: Record<string, unknown>, secret = webhookSecret) {
    const { raw, signature } = signed(payload, secret);
    return request(await app(null)).post(`/api/integrations/${integrationId}/webhook`)
      .set("Content-Type", "application/json").set("X-Plane-Signature", signature).send(raw);
  }

  const runWorker = () => delivery.run(new AbortController().signal);

  let integrationId = "";

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-integrations-");
    db = createDb(tempDb.connectionString);
    const { integrationDeliveryService } = await modules();
    delivery = integrationDeliveryService(db, { fetchImpl: planeFetch as unknown as typeof fetch });
    await import("../services/issues.js");
    const now = new Date();
    await db.insert(companies).values([
      { id: companyId, name: "Integrations Co", issuePrefix: `I${companyId.slice(0, 5).toUpperCase()}` },
      { id: otherCompanyId, name: "Other Co", issuePrefix: `O${otherCompanyId.slice(0, 5).toUpperCase()}` },
    ] as Array<typeof companies.$inferInsert>);
    await db.insert(authUsers).values(Object.entries(u).map(([key, id]) => ({
      id, name: `User ${key}`, email: `${key}@example.test`, createdAt: now, updatedAt: now,
    })));
    await db.insert(companyMemberships).values(Object.entries(u).map(([key, id]) => ({
      companyId: key === "outsider" ? otherCompanyId : companyId, principalType: "user", principalId: id,
      status: "active", membershipRole: roles[key as keyof typeof u],
    })));
    await db.insert(projects).values([
      { id: projectId, companyId, name: "Synced project", status: "planned" },
      { id: otherProjectId, companyId, name: "Unsynced project", status: "planned" },
    ] as Array<typeof projects.$inferInsert>);
    await db.insert(projectAccessMembers).values([
      { companyId, projectId, subjectType: "user", subjectId: u.developer, role: "developer" },
      { companyId, projectId, subjectType: "user", subjectId: u.viewer, role: "viewer" },
      { companyId, projectId: otherProjectId, subjectType: "user", subjectId: u.otherDeveloper, role: "developer" },
    ]);
  }, 120_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  beforeEach(() => {
    calls.length = 0;
    failWith = null;
  });

  it("lets an owner connect Plane and never returns the key or webhook secret", async () => {
    const res = await request(await app("owner")).post(`/api/companies/${companyId}/integrations`).send({
      type: "plane", name: "Plane", projectId,
      config: { workspaceSlug: "acme", planeProjectId },
      credential: { apiKey }, webhookSecret,
    });
    expect(res.status).toBe(201);
    integrationId = res.body.integration.id;
    expect(res.body.integration).toMatchObject({
      type: "plane", projectId, hasCredential: true, credentialLast4: "mnop", hasWebhookSecret: true,
      webhookUrl: `https://paperclip.example/api/integrations/${integrationId}/webhook`,
      config: { baseUrl: "https://api.plane.so", workspaceSlug: "acme", planeProjectId },
    });
    expect(JSON.stringify(res.body)).not.toContain(apiKey);
    expect(JSON.stringify(res.body)).not.toContain(webhookSecret);
    const [row] = await db.select().from(integrations).where(eq(integrations.id, integrationId));
    expect(JSON.stringify(row!.credentialCiphertext)).not.toContain(apiKey);
    const audit = await db.select().from(auditLogs).where(eq(auditLogs.resourceId, integrationId));
    expect(audit.map((entry) => entry.action)).toContain("integration.connected");
    expect(JSON.stringify(audit)).not.toContain(apiKey);
  });

  it("rejects a Plane connection without a project, or with an http URL", async () => {
    const owner = await app("owner");
    const noProject = await request(owner).post(`/api/companies/${companyId}/integrations`).send({
      type: "plane", name: "No project", config: { workspaceSlug: "acme", planeProjectId }, credential: { apiKey },
    });
    expect(noProject.status).toBe(422);
    const http = await request(owner).post(`/api/companies/${companyId}/integrations`).send({
      type: "plane", name: "HTTP", projectId, config: { baseUrl: "http://plane.internal", workspaceSlug: "acme", planeProjectId }, credential: { apiKey },
    });
    expect(http.status).toBe(422);
  });

  it("tests the connection with the stored key", async () => {
    const res = await request(await app("owner")).post(`/api/integrations/${integrationId}/test`);
    expect(res.status).toBe(200);
    expect(res.body.health).toMatchObject({ ok: true, message: "Connected to Plane project Plane Project" });
    expect(calls.every((call) => call.apiKey === apiKey)).toBe(true);
  });

  it("shows the integration only to people who may use it", async () => {
    const developerList = await request(await app("developer")).get(`/api/companies/${companyId}/integrations`);
    expect(developerList.body.integrations.map((row: { id: string }) => row.id)).toEqual([integrationId]);
    for (const key of ["viewer", "otherDeveloper"] as const) {
      const list = await request(await app(key)).get(`/api/companies/${companyId}/integrations`);
      expect(list.body.integrations, key).toEqual([]);
      const read = await request(await app(key)).get(`/api/integrations/${integrationId}`);
      expect(read.status, key).toBe(404);
    }
    const outsider = await request(await app("outsider")).get(`/api/integrations/${integrationId}`);
    expect(outsider.status).toBe(404);
  });

  it("refuses management to project members and connection to non-managers", async () => {
    const developer = await app("developer");
    expect((await request(developer).patch(`/api/integrations/${integrationId}`).send({ name: "Renamed" })).status).toBe(403);
    expect((await request(developer).post(`/api/integrations/${integrationId}/test`)).status).toBe(403);
    expect((await request(developer).post(`/api/companies/${companyId}/integrations`).send({
      type: "plane", name: "Mine", projectId, config: { workspaceSlug: "acme", planeProjectId }, credential: { apiKey },
    })).status).toBe(403);
  });

  it("rejects webhooks with a bad or missing signature, and audits the rejection", async () => {
    const payload = { event: "workitem.created", event_id: randomUUID(), data: {} };
    expect((await postWebhook(integrationId, payload, "wrong-secret")).status).toBe(401);
    const unsigned = await request(await app(null)).post(`/api/integrations/${integrationId}/webhook`).send(payload);
    expect(unsigned.status).toBe(401);
    expect((await postWebhook(randomUUID(), payload)).status).toBe(401);
    const rejected = await db.select().from(auditLogs).where(eq(auditLogs.action, "integration.webhook_rejected"));
    expect(rejected.map((entry) => (entry.details as { reason?: string }).reason)).toEqual(expect.arrayContaining(["bad_signature", "missing_signature"]));
    expect(await db.select().from(integrationEvents)).toHaveLength(0);
  });

  const createdAt = new Date("2026-12-01T10:00:00.000Z").toISOString();
  const eventId = randomUUID();

  it("turns a Plane work item into a task in the linked project, once", async () => {
    const payload = {
      version: "v2", event: "workitem.created", event_id: eventId, delivery_id: randomUUID(), entity_type: "issue",
      data: { id: "wi-in-1", name: "Fix the login page", description_html: "<p>Users see a <b>blank</b> page</p>", state_id: "st-started",
        priority: "urgent", project_id: planeProjectId, identifier: "PL-7", updated_at: createdAt },
    };
    const first = await postWebhook(integrationId, payload);
    expect(first.body).toEqual({ ok: true, duplicate: false });
    const again = await postWebhook(integrationId, { ...payload, delivery_id: randomUUID() });
    expect(again.body).toEqual({ ok: true, duplicate: true });

    await runWorker();
    const [event] = await db.select().from(integrationEvents);
    expect({ status: event!.status, attempts: event!.attempts, lastError: event!.lastError }).toEqual({ status: "processed", attempts: 1, lastError: null });
    const [link] = await db.select().from(integrationLinks).where(eq(integrationLinks.remoteId, "wi-in-1"));
    const [task] = await db.select().from(issues).where(eq(issues.id, link!.localId));
    expect(task).toMatchObject({
      companyId, projectId, title: "Fix the login page", description: "Users see a blank page",
      // Plane said "started", but an unassigned task cannot be in progress: it waits at todo.
      status: "todo", priority: "critical", originKind: "integration", assigneeAgentId: null,
    });
    expect(link!.remoteUrl).toBe("https://app.plane.so/acme/browse/PL-7/");
    // Nothing was echoed back to Plane.
    expect(await db.select().from(outboundMessages)).toHaveLength(0);
  });

  it("ignores a webhook that only echoes a version Paperclip already has", async () => {
    await postWebhook(integrationId, {
      event: "workitem.updated", event_id: randomUUID(),
      data: { id: "wi-in-1", name: "Changed elsewhere?", description_html: "<p>x</p>", project_id: planeProjectId, updated_at: createdAt },
    });
    await runWorker();
    const rows = await db.select().from(integrationEvents);
    expect(rows.find((row) => row.eventType === "workitem.updated")?.status).toBe("ignored");
    const [link] = await db.select().from(integrationLinks).where(eq(integrationLinks.remoteId, "wi-in-1"));
    const [task] = await db.select().from(issues).where(eq(issues.id, link!.localId));
    expect(task!.title).toBe("Fix the login page");
  });

  it("ignores work items from another Plane project", async () => {
    await postWebhook(integrationId, {
      event: "workitem.created", event_id: randomUUID(),
      data: { id: "wi-foreign", name: "Not ours", description_html: "", project_id: randomUUID(), updated_at: createdAt },
    });
    await runWorker();
    expect(await db.select().from(integrationLinks).where(eq(integrationLinks.remoteId, "wi-foreign"))).toHaveLength(0);
  });

  it("sends a person's task change to Plane through the activity log, and not the integration's own changes", async () => {
    const { logActivity, registerActivityObserver } = await import("../services/activity-log.js");
    const unregister = registerActivityObserver((publication) => delivery.onActivity(publication));
    try {
      const taskId = randomUUID();
      await db.insert(issues).values({ id: taskId, companyId, projectId, title: "Write release notes", description: "For 2.0", status: "todo", priority: "high", identifier: "SYNC-1", createdByUserId: u.developer } as typeof issues.$inferInsert);
      await logActivity(db, { companyId, actorType: "user", actorId: u.developer, action: "issue.created", entityType: "issue", entityId: taskId });
      await logActivity(db, { companyId, actorType: "user", actorId: u.developer, action: "issue.updated", entityType: "issue", entityId: taskId });
      await logActivity(db, { companyId, actorType: "system", actorId: `integration:${integrationId}`, action: "issue.updated", entityType: "issue", entityId: taskId });
      const outsideTask = randomUUID();
      await db.insert(issues).values({ id: outsideTask, companyId, projectId: otherProjectId, title: "Elsewhere", status: "todo", priority: "low", identifier: "SYNC-2" } as typeof issues.$inferInsert);
      await logActivity(db, { companyId, actorType: "user", actorId: u.otherDeveloper, action: "issue.created", entityType: "issue", entityId: outsideTask });
      await vi.waitFor(async () => expect(await db.select().from(outboundMessages)).toHaveLength(1));

      await runWorker();
      const [message] = await db.select().from(outboundMessages);
      expect(message).toMatchObject({ status: "sent", kind: "issue.upsert", issueId: taskId });
      const create = calls.find((call) => call.method === "POST" && call.path.endsWith("/work-items/"));
      expect(create?.body).toMatchObject({
        name: "Write release notes", description_html: "<p>For 2.0</p>", priority: "high", state_id: "st-todo",
        external_source: "paperclip", external_id: taskId,
      });
      // The task has no assignee, so none is sent (Plane would otherwise use its default).
      expect(create?.body).not.toHaveProperty("assignees");
      const [link] = await db.select().from(integrationLinks).where(eq(integrationLinks.localId, taskId));
      expect(link!.remoteId).toBe("wi-out-1");

      // Sending the same unchanged task again calls Plane no more.
      calls.length = 0;
      await delivery.enqueueOutbound((await db.select().from(integrations).where(eq(integrations.id, integrationId)))[0]!, { kind: "issue.upsert", payload: { issueId: taskId }, issueId: taskId });
      await runWorker();
      expect(calls.filter((call) => call.method !== "GET")).toHaveLength(0);
    } finally {
      unregister();
    }
  });

  it("retries Plane outages, then gives up, marks the item dead and tells the person who connected it", async () => {
    const [row] = await db.select().from(integrations).where(eq(integrations.id, integrationId));
    const taskId = randomUUID();
    await db.insert(issues).values({ id: taskId, companyId, projectId, title: "Outage task", status: "todo", priority: "medium", identifier: "SYNC-3" } as typeof issues.$inferInsert);
    failWith = 503;
    await delivery.enqueueOutbound(row!, { kind: "issue.upsert", payload: { issueId: taskId }, issueId: taskId });
    await runWorker();
    let [message] = await db.select().from(outboundMessages).where(eq(outboundMessages.issueId, taskId));
    expect(message).toMatchObject({ status: "failed", attempts: 1 });
    expect(message!.nextAttemptAt!.getTime()).toBeGreaterThan(Date.now());
    expect(delivery.nextRunAt()).toBe(message!.nextAttemptAt!.getTime());

    // A refused key is not retried: the item is dead and the integration shows an error.
    failWith = 401;
    await db.update(outboundMessages).set({ nextAttemptAt: new Date(Date.now() - 1000) }).where(eq(outboundMessages.id, message!.id));
    await runWorker();
    [message] = await db.select().from(outboundMessages).where(eq(outboundMessages.issueId, taskId));
    expect(message).toMatchObject({ status: "dead", attempts: 2 });
    const [after] = await db.select().from(integrations).where(eq(integrations.id, integrationId));
    expect(after!.status).toBe("error");
    // The integration was connected through a route by the owner.
    const notices = await db.select().from(notifications).where(eq(notifications.kind, "integration_failed"));
    expect(notices.map((notice) => notice.userId)).toEqual([u.owner]);
    expect(delivery.nextRunAt()).toBeNull();
  });

  it("lets an integration manager see, retry and discard dead letters; others get 404", async () => {
    const owner = await app("owner");
    const list = await request(owner).get(`/api/companies/${companyId}/integrations/dead-letters`);
    const dead = list.body.items.find((item: { status: string }) => item.status === "dead");
    expect(dead).toMatchObject({ direction: "outbound", kind: "issue.upsert", integrationId });

    const developerList = await request(await app("developer")).get(`/api/companies/${companyId}/integrations/dead-letters`);
    expect(developerList.body.items).toEqual([]);
    expect((await request(await app("developer")).post(`/api/companies/${companyId}/integrations/dead-letters/outbound/${dead.id}/retry`)).status).toBe(404);

    await db.update(integrations).set({ status: "active" }).where(eq(integrations.id, integrationId));
    expect((await request(owner).post(`/api/companies/${companyId}/integrations/dead-letters/outbound/${dead.id}/retry`)).status).toBe(200);
    await runWorker();
    const [retried] = await db.select().from(outboundMessages).where(eq(outboundMessages.id, dead.id));
    expect(retried!.status).toBe("sent");
    expect((await request(owner).post(`/api/companies/${companyId}/integrations/dead-letters/outbound/${dead.id}/discard`)).status).toBe(404);
  });

  it("holds deliveries while paused and sends them on resume", async () => {
    const owner = await app("owner");
    expect((await request(owner).patch(`/api/integrations/${integrationId}`).send({ status: "paused" })).body.integration.status).toBe("paused");
    await postWebhook(integrationId, {
      event: "workitem.created", event_id: randomUUID(),
      data: { id: "wi-in-2", name: "Arrived while paused", description_html: "", project_id: planeProjectId, updated_at: createdAt, state_id: "st-backlog" },
    });
    await runWorker();
    const held = await db.select().from(integrationEvents).where(eq(integrationEvents.status, "failed"));
    expect(held).toHaveLength(1);
    expect(held[0]!.nextAttemptAt).toBeNull();
    expect(await delivery.hasPending()).toBe(false);

    expect((await request(owner).patch(`/api/integrations/${integrationId}`).send({ status: "active" })).status).toBe(200);
    expect(await delivery.hasPending()).toBe(true);
    await runWorker();
    expect(await db.select().from(integrationLinks).where(eq(integrationLinks.remoteId, "wi-in-2"))).toHaveLength(1);
  });

  it("brings Plane comments in and sends task comments out, without echoing either", async () => {
    const [link] = await db.select().from(integrationLinks).where(eq(integrationLinks.remoteId, "wi-in-1"));
    await postWebhook(integrationId, {
      event: "workitem.comment.created", event_id: randomUUID(),
      data: { id: "plane-comment-1", work_item_id: "wi-in-1", comment_html: "<p>Reproduced on Safari</p>" },
    });
    await postWebhook(integrationId, {
      event: "workitem.comment.created", event_id: randomUUID(),
      data: { id: "plane-comment-2", work_item_id: "wi-in-1", comment_html: "<p>echo</p>", external_source: "paperclip" },
    });
    await runWorker();
    const { issueService } = await import("../services/issues.js");
    const comments = await issueService(db).listComments(link!.localId);
    const bodies = (comments as Array<{ body: string }>).map((comment) => comment.body);
    expect(bodies).toEqual(expect.arrayContaining(["From Plane:\n\nReproduced on Safari"]));
    expect(bodies.some((body) => body.includes("echo"))).toBe(false);

    const local = await issueService(db).addComment(link!.localId, "Fixed in build 42", { userId: u.developer }, { authorType: "user" });
    const [row] = await db.select().from(integrations).where(eq(integrations.id, integrationId));
    await delivery.enqueueOutbound(row!, { kind: "comment.create", payload: { commentId: local.id }, issueId: link!.localId });
    await runWorker();
    const post = calls.find((call) => call.method === "POST" && call.path.endsWith("/comments/"));
    expect(post?.path).toContain("/work-items/wi-in-1/comments/");
    expect(post?.body).toMatchObject({ comment_html: "<p>User developer:</p><p>Fixed in build 42</p>", external_source: "paperclip", external_id: local.id });
  });

  it("keeps another company out of the dead-letter and permission APIs", async () => {
    const outsider = await app("outsider");
    expect((await request(outsider).get(`/api/companies/${companyId}/integrations/dead-letters`)).status).toBe(403);
    expect((await request(outsider).put(`/api/integrations/${integrationId}/permissions`).send({ subjectType: "user", subjectId: u.outsider, canUse: true })).status).toBe(404);
  });

  it("grants use to a specific person, and removing the grant hides it again", async () => {
    const owner = await app("owner");
    const grant = await request(owner).put(`/api/integrations/${integrationId}/permissions`).send({ subjectType: "user", subjectId: u.otherDeveloper, canUse: true });
    expect(grant.status).toBe(200);
    expect((await request(await app("otherDeveloper")).get(`/api/integrations/${integrationId}`)).status).toBe(200);
    expect((await request(owner).delete(`/api/integrations/${integrationId}/permissions/${grant.body.permission.id}`)).status).toBe(200);
    expect((await request(await app("otherDeveloper")).get(`/api/integrations/${integrationId}`)).status).toBe(404);
  });
});
