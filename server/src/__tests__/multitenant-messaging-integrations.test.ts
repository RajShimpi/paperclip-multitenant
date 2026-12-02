/**
 * Phase 8: WhatsApp (Cloud API), Outlook (Microsoft Graph) and Microsoft Teams (registration of
 * an existing chat endpoint) through the integration framework. External services are mocks.
 */

import { createHmac, randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  authUsers,
  companies,
  companyMemberships,
  createDb,
  integrationLinks,
  integrations,
  issueComments,
  issues,
  outboundMessages,
  projectAccessMembers,
  projects,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { msteamsProvider } from "../integrations/msteams/msteams-provider.js";
import { clearOutlookTokenCache } from "../integrations/outlook/outlook-provider.js";
import type { ProviderContext } from "../integrations/types.js";

vi.mock("../services/issue-assignment-wakeup.js", () => ({ queueIssueAssignmentWakeup: vi.fn() }));

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
type Db = ReturnType<typeof createDb>;
type Actor = Express.Request["actor"];

describe("Microsoft Teams registration health", () => {
  const base = (endpoint: ProviderContext["chatEndpoint"]): ProviderContext => ({
    integration: { id: "i", companyId: "c", projectId: "p1", type: "msteams", name: "Teams", config: { chatEndpointId: "e" } },
    credential: null, webhookSecret: null, webhookUrl: "", state: {}, chatEndpoint: endpoint, fetch: globalThis.fetch,
  });
  it("is healthy only for an active Teams endpoint that creates tasks in the integration's project", async () => {
    expect((await msteamsProvider.validate(base(null))).ok).toBe(false);
    expect((await msteamsProvider.validate(base({ id: "e", provider: "slack", status: "active", projectId: "p1", label: null }))).message).toContain("not a Microsoft Teams");
    expect((await msteamsProvider.validate(base({ id: "e", provider: "microsoft-teams", status: "active", projectId: "p2", label: null }))).message).toContain("different project");
    expect((await msteamsProvider.validate(base({ id: "e", provider: "microsoft-teams", status: "paused", projectId: "p1", label: null }))).ok).toBe(false);
    expect(await msteamsProvider.validate(base({ id: "e", provider: "microsoft-teams", status: "active", projectId: "p1", label: "Helpdesk bot" })))
      .toMatchObject({ ok: true, message: "Teams endpoint Helpdesk bot is active and scoped to this project" });
  });
});

describeEmbeddedPostgres("WhatsApp and Outlook", { concurrent: false }, () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let delivery!: import("../integrations/integration-delivery.js").IntegrationDeliveryService;
  const companyId = randomUUID();
  const projectId = randomUUID();
  const u = { owner: `owner-${randomUUID()}`, developer: `dev-${randomUUID()}` };
  const appSecret = "meta-app-secret-123";
  const verifyToken = "verify-token-abcdefghijklmnop";
  const clientState = "graph-client-state-secret";
  const mailbox = "support@contoso.example";

  const calls: Array<{ method: string; url: string; body: any; headers: Headers }> = [];
  let subscriptionCounter = 0;
  let waCounter = 0;
  const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const target = String(url);
    const method = init?.method ?? "GET";
    let body: any;
    try { body = init?.body ? JSON.parse(String(init.body)) : undefined; } catch { body = String(init?.body); }
    calls.push({ method, url: target, body, headers: new Headers(init?.headers) });
    const json = (status: number, value: unknown) => new Response(JSON.stringify(value), { status, headers: { "Content-Type": "application/json" } });
    if (target.includes("graph.facebook.com") && target.includes("/messages")) return json(200, { messaging_product: "whatsapp", messages: [{ id: `wamid.out${++waCounter}` }] });
    if (target.includes("graph.facebook.com")) return json(200, { display_phone_number: "+1 555 0100" });
    if (target.includes("login.microsoftonline.com")) return json(200, { access_token: "graph-token", expires_in: 3599, token_type: "Bearer" });
    if (target.endsWith("/v1.0/subscriptions") && method === "POST") {
      subscriptionCounter += 1;
      return json(201, { id: `sub-${subscriptionCounter}`, expirationDateTime: new Date(Date.now() + 6 * 24 * 3600_000).toISOString() });
    }
    if (target.includes("/v1.0/subscriptions/") && method === "PATCH") return json(200, { id: target.split("/").pop(), expirationDateTime: body.expirationDateTime });
    if (target.includes("/messages/msg-own")) return json(200, { id: "msg-own", conversationId: "conv-1", from: { emailAddress: { address: mailbox } }, subject: "Re: Refund", body: { contentType: "text", content: "ours" } });
    if (/\/messages\/msg-\d+\?/.test(target)) {
      const id = target.match(/messages\/(msg-\d+)/)![1];
      return json(200, { id, conversationId: "conv-1", subject: "Refund please", from: { emailAddress: { address: "buyer@example.net", name: "Buyer" } }, body: { contentType: "html", content: "<p>Order <b>42</b> arrived broken</p>" } });
    }
    if (target.includes("/reply") && method === "POST") return new Response(null, { status: 202 });
    if (target.includes("mailFolders/inbox")) return json(200, { id: "inbox", displayName: "Inbox" });
    return json(404, {});
  });

  function actor(key: keyof typeof u): Actor {
    return { type: "board", userId: u[key], source: "session", isInstanceAdmin: false, companyIds: [companyId], memberships: [{ companyId, membershipRole: key === "owner" ? "owner" : "project_member", status: "active" }] };
  }

  async function app(key: keyof typeof u | null) {
    const [{ integrationRoutes }, { errorHandler }] = await Promise.all([import("../routes/integrations.js"), import("../middleware/index.js")]);
    const server = express();
    server.use(express.json({ verify: (req, _res, buf) => { (req as unknown as { rawBody: Buffer }).rawBody = buf; } }));
    server.use((req, _res, next) => {
      req.actor = key ? actor(key) : ({ type: "none", source: "none" } as unknown as Actor);
      next();
    });
    server.use("/api", integrationRoutes(db, { delivery, publicBaseUrl: "https://paperclip.example", fetchImpl: fetchMock as unknown as typeof fetch }));
    server.use(errorHandler);
    return server;
  }

  const run = () => delivery.run(new AbortController().signal);
  let whatsappId = "";
  let outlookId = "";

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-messaging-integrations-");
    db = createDb(tempDb.connectionString);
    const { integrationDeliveryService } = await import("../integrations/integration-delivery.js");
    delivery = integrationDeliveryService(db, { fetchImpl: fetchMock as unknown as typeof fetch, publicBaseUrl: "https://paperclip.example" });
    await import("../services/issues.js");
    clearOutlookTokenCache();
    const now = new Date();
    await db.insert(companies).values({ id: companyId, name: "Messaging Co", issuePrefix: `M${companyId.slice(0, 5).toUpperCase()}` } as typeof companies.$inferInsert);
    await db.insert(authUsers).values(Object.entries(u).map(([key, id]) => ({ id, name: `User ${key}`, email: `${key}@example.test`, createdAt: now, updatedAt: now })));
    await db.insert(companyMemberships).values(Object.entries(u).map(([key, id]) => ({
      companyId, principalType: "user", principalId: id, status: "active", membershipRole: key === "owner" ? "owner" : "project_member",
    })));
    await db.insert(projects).values({ id: projectId, companyId, name: "Inbox", status: "planned" } as typeof projects.$inferInsert);
    await db.insert(projectAccessMembers).values({ companyId, projectId, subjectType: "user", subjectId: u.developer, role: "developer" });
  }, 120_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  beforeEach(() => {
    calls.length = 0;
  });

  it("refuses a Teams registration that names another company's chat endpoint", async () => {
    const res = await request(await app("owner")).post(`/api/companies/${companyId}/integrations`).send({
      type: "msteams", name: "Teams", projectId, config: { chatEndpointId: randomUUID() },
    });
    expect(res.status).toBe(422);
  });

  // ── WhatsApp ──────────────────────────────────────────────────────────────

  it("connects WhatsApp and answers Meta's verification handshake only with the right token", async () => {
    const res = await request(await app("owner")).post(`/api/companies/${companyId}/integrations`).send({
      type: "whatsapp", name: "WhatsApp", projectId,
      config: { phoneNumberId: "106540352242922", verifyToken, templateName: "follow_up" },
      credential: { accessToken: "EAAJB-system-user-token-0123456789" }, webhookSecret: appSecret,
    });
    expect(res.status).toBe(201);
    whatsappId = res.body.integration.id;
    expect(JSON.stringify(res.body)).not.toContain(appSecret);
    const anonymous = await app(null);
    const ok = await request(anonymous).get(`/api/integrations/${whatsappId}/webhook`).query({ "hub.mode": "subscribe", "hub.verify_token": verifyToken, "hub.challenge": "1158201444" });
    expect(ok.status).toBe(200);
    expect(ok.text).toBe("1158201444");
    const bad = await request(anonymous).get(`/api/integrations/${whatsappId}/webhook`).query({ "hub.mode": "subscribe", "hub.verify_token": "nope", "hub.challenge": "1" });
    expect(bad.status).toBe(403);
    expect((await request(anonymous).get(`/api/integrations/${whatsappId}/webhook`)).status).toBe(401);
  });

  function waPayload(messageId: string, timestamp: number, text = "Is my order shipped?") {
    return {
      object: "whatsapp_business_account",
      entry: [{ id: "102290129340398", changes: [{ field: "messages", value: {
        messaging_product: "whatsapp",
        metadata: { display_phone_number: "15550783881", phone_number_id: "106540352242922" },
        contacts: [{ profile: { name: "Sheena" }, wa_id: "16505551234" }],
        messages: [{ from: "16505551234", id: messageId, timestamp: String(Math.floor(timestamp / 1000)), type: "text", text: { body: text } }],
      } }] }],
    };
  }

  async function postWa(payload: unknown, secret = appSecret) {
    const raw = JSON.stringify(payload);
    return request(await app(null)).post(`/api/integrations/${whatsappId}/webhook`).set("Content-Type", "application/json")
      .set("X-Hub-Signature-256", `sha256=${createHmac("sha256", secret).update(raw).digest("hex")}`).send(raw);
  }

  it("verifies Meta's signature, and turns messages into a quarantined task per contact", async () => {
    expect((await postWa(waPayload("wamid.in1", Date.now()), "wrong-secret")).status).toBe(401);
    expect((await postWa(waPayload("wamid.in1", Date.now()))).body).toEqual({ ok: true, duplicate: false });
    expect((await postWa(waPayload("wamid.in1", Date.now()))).body).toEqual({ ok: true, duplicate: true });
    await run();
    const [link] = await db.select().from(integrationLinks).where(and(eq(integrationLinks.integrationId, whatsappId), eq(integrationLinks.remoteKind, "contact")));
    expect(link!.remoteId).toBe("16505551234");
    const [task] = await db.select().from(issues).where(eq(issues.id, link!.localId));
    expect(task).toMatchObject({ title: "WhatsApp chat with Sheena", originKind: "integration" });
    expect(task!.originId).toBe(`${whatsappId}:whatsapp:16505551234`);
    expect(task!.sourceTrust).toMatchObject({ disposition: "quarantined" });
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, task!.id));
    expect(comments.map((comment) => comment.body)).toEqual(["Sheena wrote:\n\nIs my order shipped?"]);
  });

  it("replies with free text inside the 24-hour window and a template after it", async () => {
    const [link] = await db.select().from(integrationLinks).where(and(eq(integrationLinks.integrationId, whatsappId), eq(integrationLinks.remoteKind, "contact")));
    const developer = await app("developer");
    expect((await request(developer).post(`/api/issues/${link!.localId}/integration-replies`).send({ body: "Yes, it ships today." })).status).toBe(202);
    await run();
    const sent = calls.find((call) => call.url.includes("/106540352242922/messages"))!;
    expect(sent.url).toBe("https://graph.facebook.com/v23.0/106540352242922/messages");
    expect(sent.headers.get("authorization")).toBe("Bearer EAAJB-system-user-token-0123456789");
    expect(sent.body).toEqual({ messaging_product: "whatsapp", recipient_type: "individual", to: "16505551234", type: "text", text: { body: "Yes, it ships today." } });

    calls.length = 0;
    await db.update(integrationLinks).set({ remoteVersion: new Date(Date.now() - 25 * 3600_000).toISOString() }).where(eq(integrationLinks.id, link!.id));
    expect((await request(developer).post(`/api/issues/${link!.localId}/integration-replies`).send({ body: "Following up" })).status).toBe(202);
    await run();
    const template = calls.find((call) => call.url.includes("/messages"))!;
    expect(template.body).toMatchObject({ type: "template", template: { name: "follow_up", language: { code: "en_US" } } });
  });

  it("never sends internal task comments to WhatsApp", async () => {
    const [link] = await db.select().from(integrationLinks).where(and(eq(integrationLinks.integrationId, whatsappId), eq(integrationLinks.remoteKind, "contact")));
    const [row] = await db.select().from(integrations).where(eq(integrations.id, whatsappId));
    const { issueService } = await import("../services/issues.js");
    const comment = await issueService(db).addComment(link!.localId, "internal: customer seems upset", { userId: u.developer }, { authorType: "user" });
    await delivery.enqueueOutbound(row!, { kind: "comment.create", payload: { commentId: comment.id }, issueId: link!.localId });
    await run();
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(0);
  });

  // ── Outlook ───────────────────────────────────────────────────────────────

  it("connects Outlook, creates the Graph subscription and keeps a renewal deadline", async () => {
    const res = await request(await app("owner")).post(`/api/companies/${companyId}/integrations`).send({
      type: "outlook", name: "Support inbox", projectId,
      config: { tenantId: "11111111-2222-3333-4444-555555555555", mailbox },
      credential: { clientId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", clientSecret: "graph-client-secret-value" },
      webhookSecret: clientState,
    });
    expect(res.status).toBe(201);
    outlookId = res.body.integration.id;
    expect(await delivery.hasPending()).toBe(true);
    await run();
    const tokenCall = calls.find((call) => call.url.includes("login.microsoftonline.com"))!;
    expect(tokenCall.url).toBe("https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/oauth2/v2.0/token");
    expect(String(tokenCall.body)).toContain("grant_type=client_credentials");
    const create = calls.find((call) => call.url.endsWith("/v1.0/subscriptions"))!;
    expect(create.headers.get("authorization")).toBe("Bearer graph-token");
    expect(create.body).toMatchObject({
      changeType: "created", clientState,
      notificationUrl: `https://paperclip.example/api/integrations/${outlookId}/webhook`,
      lifecycleNotificationUrl: `https://paperclip.example/api/integrations/${outlookId}/webhook`,
      resource: `users/${encodeURIComponent(mailbox)}/mailFolders('Inbox')/messages`,
    });
    const [row] = await db.select().from(integrations).where(eq(integrations.id, outlookId));
    expect(row!.state).toMatchObject({ subscriptionId: "sub-1" });
    // Renewal is due a day before the subscription expires: a real deadline, not a poll.
    expect(row!.nextMaintenanceAt!.getTime()).toBeGreaterThan(Date.now() + 4 * 24 * 3600_000);
    expect(delivery.nextRunAt()).toBe(row!.nextMaintenanceAt!.getTime());
    expect(await delivery.hasPending()).toBe(false);
  });

  it("echoes Graph's validation token and refuses notifications without our clientState", async () => {
    const anonymous = await app(null);
    const validation = await request(anonymous).post(`/api/integrations/${outlookId}/webhook`).query({ validationToken: "Validation: Token-123" }).set("Content-Type", "text/plain").send("");
    expect(validation.status).toBe(200);
    expect(validation.headers["content-type"]).toContain("text/plain");
    expect(validation.text).toBe("Validation: Token-123");
    const forged = await request(anonymous).post(`/api/integrations/${outlookId}/webhook`).send({
      value: [{ subscriptionId: "sub-1", clientState: "guess", changeType: "created", resourceData: { id: "msg-1" } }],
    });
    expect(forged.status).toBe(401);
  });

  it("turns new emails into a quarantined task, skips our own, and replies to the thread", async () => {
    const anonymous = await app(null);
    const notify = (ids: string[]) => request(anonymous).post(`/api/integrations/${outlookId}/webhook`).send({
      value: ids.map((id) => ({ subscriptionId: "sub-1", clientState, changeType: "created", resource: `Users/x/Messages/${id}`, resourceData: { id }, tenantId: "t" })),
    });
    expect((await notify(["msg-1", "msg-own"])).status).toBe(200);
    await run();
    const [link] = await db.select().from(integrationLinks).where(and(eq(integrationLinks.integrationId, outlookId), eq(integrationLinks.remoteKind, "conversation")));
    expect(link).toMatchObject({ remoteId: "conv-1", remoteVersion: "msg-1" });
    const [task] = await db.select().from(issues).where(eq(issues.id, link!.localId));
    expect(task).toMatchObject({ title: "Refund please" });
    expect(task!.sourceTrust).toMatchObject({ disposition: "quarantined" });
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, task!.id));
    expect(comments.map((comment) => comment.body)).toEqual(["Email from Buyer <buyer@example.net>:\n\nOrder 42 arrived broken"]);

    calls.length = 0;
    expect((await request(await app("developer")).post(`/api/issues/${task!.id}/integration-replies`).send({ body: "A replacement is on its way." })).status).toBe(202);
    await run();
    const reply = calls.find((call) => call.url.includes("/reply"))!;
    expect(reply.url).toBe(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(mailbox)}/messages/msg-1/reply`);
    expect(reply.body).toEqual({ comment: "A replacement is on its way." });
    const [sent] = await db.select().from(outboundMessages).where(eq(outboundMessages.kind, "reply.public"));
    expect(sent).toBeDefined();
  });

  it("recreates the subscription after Graph removes it, and renews it when the deadline comes", async () => {
    const anonymous = await app(null);
    const lifecycle = await request(anonymous).post(`/api/integrations/${outlookId}/webhook`).send({
      value: [{ subscriptionId: "sub-1", clientState, lifecycleEvent: "subscriptionRemoved", subscriptionExpirationDateTime: "2026-12-05T00:00:00Z", tenantId: "t" }],
    });
    expect(lifecycle.status).toBe(200);
    await run(); // processes the lifecycle event, which asks for maintenance
    await run(); // runs the maintenance
    expect(calls.filter((call) => call.url.endsWith("/v1.0/subscriptions") && call.method === "POST")).toHaveLength(1);
    let [row] = await db.select().from(integrations).where(eq(integrations.id, outlookId));
    expect(row!.state).toMatchObject({ subscriptionId: "sub-2" });
    expect(row!.state).not.toHaveProperty("recreate");

    calls.length = 0;
    await db.update(integrations).set({
      nextMaintenanceAt: new Date(Date.now() - 1000),
      state: { subscriptionId: "sub-2", subscriptionExpiresAt: new Date(Date.now() + 3600_000).toISOString() },
    }).where(eq(integrations.id, outlookId));
    await run();
    const renew = calls.find((call) => call.method === "PATCH")!;
    expect(renew.url).toBe("https://graph.microsoft.com/v1.0/subscriptions/sub-2");
    [row] = await db.select().from(integrations).where(eq(integrations.id, outlookId));
    expect(Date.parse(String(row!.state.subscriptionExpiresAt))).toBeGreaterThan(Date.now() + 6 * 24 * 3600_000);
  });
});

describeEmbeddedPostgres("integration links after a send", () => {
  it("keeps the existing link instead of failing when a remote id is already linked", async () => {
    const temp = await startEmbeddedPostgresTestDatabase("paperclip-link-conflict-");
    const db = createDb(temp.connectionString);
    try {
      const companyId = randomUUID();
      const projectId = randomUUID();
      await db.insert(companies).values({ id: companyId, name: "Links", issuePrefix: `L${companyId.slice(0, 5).toUpperCase()}` } as typeof companies.$inferInsert);
      await db.insert(projects).values({ id: projectId, companyId, name: "P", status: "planned" } as typeof projects.$inferInsert);
      const [row] = await db.insert(integrations).values({ companyId, projectId, type: "whatsapp", name: "W", config: {} }).returning();
      const { createIntegrationSink } = await import("../integrations/integration-sink.js");
      const sink = createIntegrationSink(db, row!);
      const first = await sink.saveLink({ localKind: "comment", localId: randomUUID(), remoteKind: "message", remoteId: "wamid.same" });
      const second = await sink.saveLink({ localKind: "comment", localId: randomUUID(), remoteKind: "message", remoteId: "wamid.same" });
      expect(second.id).toBe(first.id);
    } finally {
      await db.$client.end({ timeout: 1 });
      await temp.cleanup();
    }
  }, 120_000);
});
