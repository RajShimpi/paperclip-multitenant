/**
 * Phase 3 invites: email-bound, project-scoped, single-use, expiring, resendable
 * and revocable, through the real access routes and a migrated Postgres.
 */

import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  auditLogs,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  invites,
  principalPermissionGrants,
  projectAccessMembers,
  projects,
} from "@paperclipai/db";
import { grantsForHumanRole } from "../services/company-member-roles.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { setEmailTransportForTests, type EmailMessage, type EmailTransport } from "../services/email/transport.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;
type Db = ReturnType<typeof createDb>;
type Actor = Express.Request["actor"];

class CapturingTransport implements EmailTransport {
  readonly kind = "outbox" as const;
  readonly configured = true;
  readonly sent: EmailMessage[] = [];
  async send(message: EmailMessage) {
    this.sent.push(message);
  }
}

describeEmbeddedPostgres("email-bound project invites", { concurrent: false }, () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const mail = new CapturingTransport();
  const companyId = randomUUID();
  const otherCompanyId = randomUUID();
  const p1 = randomUUID();
  const p2 = randomUUID();
  const foreignProject = randomUUID();
  const users = {
    owner: `owner-${randomUUID()}`,
    manager: `manager-${randomUUID()}`,
    invitee: `invitee-${randomUUID()}`,
    stranger: `stranger-${randomUUID()}`,
    second: `second-${randomUUID()}`,
    racerA: `racer-a-${randomUUID()}`,
    racerB: `racer-b-${randomUUID()}`,
  };
  const emails: Record<keyof typeof users, string> = {
    owner: "owner@example.test",
    manager: "manager@example.test",
    invitee: "Invitee@Example.test",
    stranger: "stranger@example.test",
    second: "second@example.test",
    racerA: "racer-a@example.test",
    racerB: "racer-b@example.test",
  };

  function actor(key: keyof typeof users): Actor {
    const memberships = key === "owner"
      ? [{ companyId, membershipRole: "owner", status: "active" }]
      : key === "manager" ? [{ companyId, membershipRole: "manager", status: "active" }] : [];
    return {
      type: "board",
      userId: users[key],
      source: "session",
      isInstanceAdmin: false,
      companyIds: memberships.map((membership) => membership.companyId),
      memberships,
    };
  }

  async function app(key: keyof typeof users) {
    const [{ accessRoutes }, { errorHandler }] = await Promise.all([
      import("../routes/access.js"),
      import("../middleware/index.js"),
    ]);
    const server = express();
    server.use(express.json());
    server.use((req, _res, next) => {
      req.actor = actor(key);
      next();
    });
    server.use("/api", accessRoutes(db, {
      deploymentMode: "authenticated",
      deploymentExposure: "private",
      bindHost: "127.0.0.1",
      allowedHostnames: [],
      authPublicBaseUrl: "https://paperclip.example.test",
    }));
    server.use(errorHandler);
    return server;
  }

  const createInvite = async (by: keyof typeof users, body: Record<string, unknown>) =>
    request(await app(by)).post(`/api/companies/${companyId}/invites`).send({ allowedJoinTypes: "human", ...body });
  const accept = async (by: keyof typeof users, token: string) =>
    request(await app(by)).post(`/api/invites/${token}/accept`).send({ requestType: "human" });

  beforeAll(async () => {
    setEmailTransportForTests(mail);
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-mt-invites-");
    db = createDb(tempDb.connectionString);
    await import("../routes/access.js");
    const now = new Date();
    await db.insert(companies).values([
      { id: companyId, name: "Invite Co", issuePrefix: `V${companyId.slice(0, 5).toUpperCase()}` },
      { id: otherCompanyId, name: "Elsewhere", issuePrefix: `E${otherCompanyId.slice(0, 5).toUpperCase()}` },
    ] as Array<typeof companies.$inferInsert>);
    await db.insert(authUsers).values(Object.entries(users).map(([key, id]) => ({
      id, name: key, email: emails[key as keyof typeof users], createdAt: now, updatedAt: now,
    })));
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: users.owner, status: "active", membershipRole: "owner" },
      { companyId, principalType: "user", principalId: users.manager, status: "active", membershipRole: "manager" },
    ]);
    // Joining writes a role's default grants; seed the owner's as the app would.
    await db.insert(principalPermissionGrants).values(grantsForHumanRole("owner").map((grant) => ({
      companyId, principalType: "user", principalId: users.owner, permissionKey: grant.permissionKey,
    })));
    await db.insert(projects).values([
      { id: p1, companyId, name: "One", status: "planned" },
      { id: p2, companyId, name: "Two", status: "planned" },
      { id: foreignProject, companyId: otherCompanyId, name: "Foreign", status: "planned" },
    ] as Array<typeof projects.$inferInsert>);
    await db.insert(projectAccessMembers).values({ companyId, projectId: p1, subjectType: "user", subjectId: users.manager, role: "project_admin" });
  }, 180_000);

  afterAll(async () => {
    setEmailTransportForTests(null);
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  it("creates an email-bound member invite to specific projects, emails it, and never returns the token hash", async () => {
    const res = await createInvite("owner", { humanRole: "project_member", email: "Invitee@Example.test", projects: [{ projectId: p1, role: "developer" }] });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ email: "invitee@example.test", emailSent: true, projects: [{ projectId: p1, role: "developer" }] });
    expect(res.body.tokenHash).toBeUndefined();
    const email = mail.sent.find((message) => message.kind === "invite");
    expect(email?.to).toBe("invitee@example.test");
    expect(email?.text).toContain(res.body.token);
    const expiresInDays = (new Date(res.body.expiresAt).getTime() - Date.now()) / 86_400_000;
    expect(expiresInDays).toBeGreaterThan(6.9);
    expect(expiresInDays).toBeLessThanOrEqual(7);

    const list = await request(await app("owner")).get(`/api/companies/${companyId}/invites`).query({ state: "active" });
    expect(list.status).toBe(200);
    const listed = list.body.invites.find((invite: { id: string }) => invite.id === res.body.id);
    expect(listed).toMatchObject({ email: "invitee@example.test", state: "active", projects: [{ projectId: p1, role: "developer" }] });
    expect(JSON.stringify(list.body)).not.toContain("tokenHash");
  });

  it("rejects invalid invite shapes and other companies' projects", async () => {
    expect((await createInvite("owner", { allowedJoinTypes: "agent", email: "x@example.test" })).status).toBe(422);
    expect((await createInvite("owner", { humanRole: "project_member", email: "x@example.test", projects: [{ projectId: foreignProject }] })).status).toBe(422);
    expect((await createInvite("owner", { humanRole: "project_member", email: "not-an-email", projects: [{ projectId: p1 }] })).status).toBe(400);
  });

  it("accepts only for the invited address, then never again", async () => {
    const created = await createInvite("owner", { humanRole: "project_member", email: emails.invitee, projects: [{ projectId: p1, role: "viewer" }] });
    const token = created.body.token as string;

    const wrong = await accept("stranger", token);
    expect(wrong.status).toBe(404);
    const denied = await db.select().from(auditLogs).where(and(eq(auditLogs.action, "invite.accepted"), eq(auditLogs.outcome, "denied")));
    expect(denied.length).toBeGreaterThan(0);

    const ok = await accept("invitee", token);
    expect(ok.status).toBe(202);
    expect(ok.body.status).toBe("approved");
    const [membership] = await db.select().from(companyMemberships)
      .where(and(eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalId, users.invitee)));
    expect(membership?.membershipRole).toBe("project_member");
    const [projectRow] = await db.select().from(projectAccessMembers)
      .where(and(eq(projectAccessMembers.projectId, p1), eq(projectAccessMembers.subjectId, users.invitee)));
    expect(projectRow?.role).toBe("viewer");
    const p2Rows = await db.select().from(projectAccessMembers)
      .where(and(eq(projectAccessMembers.projectId, p2), eq(projectAccessMembers.subjectId, users.invitee)));
    expect(p2Rows).toHaveLength(0);

    // Single use: another account (even one with the right address) cannot reuse it.
    expect((await accept("stranger", token)).status).toBe(404);
  });

  it("refuses expired and revoked invites", async () => {
    const expired = await createInvite("owner", { humanRole: "project_member", email: emails.second, projects: [{ projectId: p1 }] });
    await db.update(invites).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(invites.id, expired.body.id));
    expect((await accept("second", expired.body.token)).status).toBe(404);

    const revoked = await createInvite("owner", { humanRole: "project_member", email: emails.second, projects: [{ projectId: p1 }] });
    expect((await request(await app("owner")).post(`/api/invites/${revoked.body.id}/revoke`)).status).toBe(200);
    expect((await accept("second", revoked.body.token)).status).toBe(404);
  });

  it("resends with a new link, so the old link stops working", async () => {
    mail.sent.length = 0;
    const created = await createInvite("owner", { humanRole: "viewer", email: emails.second, projects: [{ projectId: p2, role: "viewer" }] });
    const resent = await request(await app("owner")).post(`/api/invites/${created.body.id}/resend`);
    expect(resent.status).toBe(200);
    expect(resent.body.token).not.toBe(created.body.token);
    expect(resent.body.emailSent).toBe(true);
    expect(mail.sent.filter((message) => message.kind === "invite")).toHaveLength(2);
    const [row] = await db.select().from(invites).where(eq(invites.id, created.body.id));
    expect(row?.sendCount).toBe(2);

    expect((await accept("second", created.body.token)).status).toBe(404);
    expect((await accept("second", resent.body.token)).status).toBe(202);
  });

  it("lets a project's manager invite members to that project only, never above member", async () => {
    const ok = await createInvite("manager", { humanRole: "project_member", email: "new@example.test", projects: [{ projectId: p1, role: "developer" }] });
    expect(ok.status).toBe(201);
    expect((await createInvite("manager", { humanRole: "project_member", email: "new2@example.test", projects: [{ projectId: p2 }] })).status).toBe(403);
    expect((await createInvite("manager", { humanRole: "operator", email: "new3@example.test", projects: [{ projectId: p1 }] })).status).toBe(403);
    expect((await createInvite("manager", { humanRole: "project_member", email: "new4@example.test", projects: [{ projectId: p1, role: "project_admin" }] })).status).toBe(403);
    expect((await createInvite("manager", { allowedJoinTypes: "both" })).status).toBe(403);
  });

  it("does not let a company-wide role without users:invite invite through the project-admin path", async () => {
    await db.delete(principalPermissionGrants).where(and(
      eq(principalPermissionGrants.principalId, users.owner),
      eq(principalPermissionGrants.permissionKey, "users:invite"),
    ));
    try {
      const res = await createInvite("owner", { humanRole: "project_member", email: "y@example.test", projects: [{ projectId: p1 }] });
      expect(res.status).toBe(403);
    } finally {
      await db.insert(principalPermissionGrants).values({ companyId, principalType: "user", principalId: users.owner, permissionKey: "users:invite" });
    }
  });

  it("answers 404, not 403, when someone outside the company touches its invite", async () => {
    const created = await createInvite("owner", { humanRole: "project_member", email: "x@example.test", projects: [{ projectId: p1 }] });
    const outsider = await request(await app("stranger")).post(`/api/invites/${created.body.id}/revoke`);
    const missing = await request(await app("stranger")).post(`/api/invites/${randomUUID()}/revoke`);
    expect(outsider.status).toBe(404);
    expect(outsider.body).toEqual(missing.body);
    expect((await request(await app("stranger")).post(`/api/invites/${created.body.id}/resend`)).status).toBe(404);
  });

  it("lets only one of two people accept the same link invite, even at the same time", async () => {
    const created = await createInvite("owner", { humanRole: "operator" });
    expect(created.status).toBe(201);
    const results = await Promise.all([accept("racerA", created.body.token), accept("racerB", created.body.token)]);
    const statuses = results.map((res) => res.status);
    expect(statuses.filter((status) => status === 202)).toHaveLength(1);
    expect(statuses.filter((status) => status === 404)).toHaveLength(1);
    const joined = await db.select().from(companyMemberships).where(and(
      eq(companyMemberships.companyId, companyId),
      eq(companyMemberships.principalType, "user"),
    ));
    const racers = joined.filter((row) => row.principalId === users.racerA || row.principalId === users.racerB);
    expect(racers).toHaveLength(1);
  });
});
