import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { companies, companyMemberships, createDb, notifications } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { meRoutes } from "../routes/me.js";
import { notifyUser } from "../services/notifications.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

type Db = ReturnType<typeof createDb>;
type Actor = Express.Request["actor"];

function member(userId: string, companyId: string, role: string): Actor {
  return {
    type: "board",
    userId,
    source: "session",
    companyIds: [companyId],
    memberships: [{ companyId, membershipRole: role, status: "active" }],
    isInstanceAdmin: false,
  };
}

function appFor(db: Db, actor: Actor) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", meRoutes(db));
  app.use(errorHandler);
  return app;
}

describeEmbeddedPostgres("me capabilities and notifications", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const companyA = randomUUID();
  const companyB = randomUUID();
  const users = { owner: "u-me-owner", viewer: "u-me-viewer", scoped: "u-me-member", manager: "u-me-manager", ownerB: "u-me-owner-b" };

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-me-notifications-");
    db = createDb(tempDb.connectionString);
    await db.insert(companies).values([
      { id: companyA, name: "Company A", issuePrefix: `A${companyA.slice(0, 5).toUpperCase()}` },
      { id: companyB, name: "Company B", issuePrefix: `B${companyB.slice(0, 5).toUpperCase()}` },
    ] as Array<typeof companies.$inferInsert>);
    await db.insert(companyMemberships).values([
      { companyId: companyA, principalType: "user", principalId: users.owner, status: "active", membershipRole: "owner" },
      { companyId: companyA, principalType: "user", principalId: users.viewer, status: "active", membershipRole: "viewer" },
      { companyId: companyA, principalType: "user", principalId: users.scoped, status: "active", membershipRole: "project_member" },
      { companyId: companyA, principalType: "user", principalId: users.manager, status: "active", membershipRole: "manager" },
      { companyId: companyB, principalType: "user", principalId: users.ownerB, status: "active", membershipRole: "owner" },
    ]);
  }, 90_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  it("reports the owner's role and governance capabilities", async () => {
    const res = await request(appFor(db, member(users.owner, companyA, "owner"))).get(`/api/companies/${companyA}/me/capabilities`);
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body).toMatchObject({ role: "owner", projectScoped: false, hasUnreadNotifications: false });
    expect(res.body.can).toMatchObject({ viewAudit: true, manageIntegrations: true, createProjects: true, listUsers: true, orgSettings: true });
  });

  it("marks project-scoped roles and withholds governance capabilities from them", async () => {
    for (const [userId, role] of [[users.viewer, "viewer"], [users.scoped, "project_member"], [users.manager, "manager"]] as const) {
      const res = await request(appFor(db, member(userId, companyA, role))).get(`/api/companies/${companyA}/me/capabilities`);
      expect(res.status, role).toBe(200);
      expect(res.body.role, role).toBe(role);
      expect(res.body.projectScoped, role).toBe(true);
      expect(res.body.can, role).toMatchObject({ viewAudit: false, manageIntegrations: false, orgSettings: false, viewAllCosts: false });
    }
  });

  it("refuses capabilities for a company the person does not belong to", async () => {
    const res = await request(appFor(db, member(users.ownerB, companyB, "owner"))).get(`/api/companies/${companyA}/me/capabilities`);
    expect(res.status).toBe(403);
  });

  it("answers 404 for a malformed company id", async () => {
    const res = await request(appFor(db, member(users.owner, companyA, "owner"))).get("/api/companies/not-a-uuid/me/capabilities");
    expect(res.status).toBe(404);
  });

  it("records notices once per unread dedupe key and shows each person only their own", async () => {
    const notice = { companyId: companyA, userId: users.viewer, kind: "gitlab_reconnect" as const, title: "Reconnect GitLab", dedupeKey: "gitlab:1" };
    await notifyUser(db, notice);
    await notifyUser(db, notice);
    await notifyUser(db, { companyId: companyA, userId: users.owner, kind: "invite_accepted", title: "Someone joined" });
    await notifyUser(db, { companyId: companyB, userId: users.viewer, kind: "agent_paused", title: "Other company notice" });

    const viewerApp = appFor(db, member(users.viewer, companyA, "viewer"));
    const list = await request(viewerApp).get(`/api/companies/${companyA}/me/notifications`);
    expect(list.status).toBe(200);
    expect(list.body.unreadCount).toBe(1);
    expect(list.body.notifications.map((row: { title: string }) => row.title)).toEqual(["Reconnect GitLab"]);

    const caps = await request(viewerApp).get(`/api/companies/${companyA}/me/capabilities`);
    expect(caps.body.hasUnreadNotifications).toBe(true);
  });

  it("lets a viewer mark their own notices read and never touches anyone else's", async () => {
    const viewerApp = appFor(db, member(users.viewer, companyA, "viewer"));
    const marked = await request(viewerApp).post(`/api/companies/${companyA}/me/notifications/read`).send({});
    expect(marked.status).toBe(200);
    expect(marked.body.marked).toBe(1);

    const ownerList = await request(appFor(db, member(users.owner, companyA, "owner"))).get(`/api/companies/${companyA}/me/notifications`);
    expect(ownerList.body.unreadCount).toBe(1);

    // Once read, the same dedupe key may raise a fresh notice.
    await notifyUser(db, { companyId: companyA, userId: users.viewer, kind: "gitlab_reconnect", title: "Reconnect GitLab", dedupeKey: "gitlab:1" });
    const again = await request(viewerApp).get(`/api/companies/${companyA}/me/notifications`);
    expect(again.body.unreadCount).toBe(1);
  });

  it("does not mark another person's notice read by id", async () => {
    const target = (await db.select().from(notifications)).find((row) => row.userId === users.owner)!;
    expect(target).toBeDefined();
    const res = await request(appFor(db, member(users.viewer, companyA, "viewer")))
      .post(`/api/companies/${companyA}/me/notifications/read`).send({ id: target.id });
    expect(res.status).toBe(200);
    expect(res.body.marked).toBe(0);
  });

  it("hides the notices endpoint from people outside the company", async () => {
    const res = await request(appFor(db, member(users.ownerB, companyB, "owner")))
      .post(`/api/companies/${companyA}/me/notifications/read`).send({});
    expect(res.status).toBe(404);
  });

  it("never throws when a notice cannot be stored", async () => {
    await expect(notifyUser(db, { companyId: randomUUID(), userId: users.viewer, kind: "agent_paused", title: "No such company" })).resolves.toBeUndefined();
  });
});
