import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditLogs, companies, companyMemberships, createDb } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { auditLogRoutes } from "../routes/audit-logs.js";
import { authorizationService } from "../services/authorization.js";
import { recordAuditEvent, redactAuditDetails } from "../services/audit-logs.js";
import { grantsForHumanRole } from "../services/company-member-roles.js";
import { DEFAULT_ORG_ROLE_MATRIX, isRoleLivePermissionKey } from "@paperclipai/shared";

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
  app.use((req, _res, next) => {
    req.actor = actor;
    next();
  });
  app.use("/api", auditLogRoutes(db));
  app.use(errorHandler);
  return app;
}

describe("role matrix and materialized role grants", () => {
  it("seeds the same materialized defaults that member creation still writes as grant rows", () => {
    for (const role of ["owner", "admin", "operator", "viewer"] as const) {
      const materialized = DEFAULT_ORG_ROLE_MATRIX[role].permissions.filter((key) => !isRoleLivePermissionKey(key));
      expect([...materialized].sort(), role).toEqual(grantsForHumanRole(role).map((grant) => grant.permissionKey).sort());
    }
  });
});

describeEmbeddedPostgres("role matrix, can() and the audit log API", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const companyA = randomUUID();
  const companyB = randomUUID();
  const users = { owner: "u-owner-a", admin: "u-admin-a", operator: "u-operator-a", viewer: "u-viewer-a", ownerB: "u-owner-b" };

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-rbac-audit-");
    db = createDb(tempDb.connectionString);
    await db.insert(companies).values([
      { id: companyA, name: "Company A", issuePrefix: `A${companyA.slice(0, 5).toUpperCase()}` },
      { id: companyB, name: "Company B", issuePrefix: `B${companyB.slice(0, 5).toUpperCase()}` },
    ] as Array<typeof companies.$inferInsert>);
    await db.insert(companyMemberships).values([
      { companyId: companyA, principalType: "user", principalId: users.owner, status: "active", membershipRole: "owner" },
      { companyId: companyA, principalType: "user", principalId: users.admin, status: "active", membershipRole: "admin" },
      { companyId: companyA, principalType: "user", principalId: users.operator, status: "active", membershipRole: "operator" },
      { companyId: companyA, principalType: "user", principalId: users.viewer, status: "active", membershipRole: "viewer" },
      { companyId: companyB, principalType: "user", principalId: users.ownerB, status: "active", membershipRole: "owner" },
    ]);
    await recordAuditEvent(db, { companyId: companyA, actorType: "user", actorUserId: users.owner, action: "member.role_changed", ip: "10.0.0.1" });
    await recordAuditEvent(db, { companyId: companyA, actorType: "user", actorUserId: users.owner, action: "invite.created" });
    await recordAuditEvent(db, { companyId: companyB, actorType: "user", actorUserId: users.ownerB, action: "invite.created" });
    await recordAuditEvent(db, { companyId: null, actorType: "user", actorUserId: users.owner, action: "auth.sign_in" });
  }, 90_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  it("evaluates governance permissions live from the seeded role matrix", async () => {
    const authz = authorizationService(db);
    const decide = (actor: Actor, action: "audit:view" | "projects:create" | "org:settings_manage") =>
      authz.can(actor, action, { type: "company", companyId: companyA });

    expect((await decide(member(users.owner, companyA, "owner"), "audit:view")).allowed).toBe(true);
    expect((await decide(member(users.admin, companyA, "admin"), "org:settings_manage")).allowed).toBe(true);
    expect((await decide(member(users.operator, companyA, "operator"), "projects:create")).allowed).toBe(true);

    const operatorAudit = await decide(member(users.operator, companyA, "operator"), "audit:view");
    expect(operatorAudit).toMatchObject({ allowed: false, hide: false, reason: "deny_missing_grant" });

    const viewer = await decide(member(users.viewer, companyA, "viewer"), "projects:create");
    expect(viewer).toMatchObject({ allowed: false, hide: false });

    // Someone from another company must not learn company A exists: hidden denial.
    const outsider = await decide(member(users.ownerB, companyB, "owner"), "audit:view");
    expect(outsider).toMatchObject({ allowed: false, hide: true, reason: "deny_missing_membership" });
  });

  it("lets owners and admins read only their own company's audit rows", async () => {
    for (const [userId, role] of [[users.owner, "owner"], [users.admin, "admin"]] as const) {
      const res = await request(appFor(db, member(userId, companyA, role))).get(`/api/companies/${companyA}/audit-logs`);
      expect(res.status).toBe(200);
      expect(res.headers["cache-control"]).toBe("no-store");
      const actions = res.body.entries.map((entry: { action: string; companyId: string }) => {
        expect(entry.companyId).toBe(companyA);
        return entry.action;
      });
      expect(actions.sort()).toEqual(["invite.created", "member.role_changed"]);
    }
  });

  it("filters by action prefix and paginates with a keyset cursor", async () => {
    const app = appFor(db, member(users.owner, companyA, "owner"));
    const filtered = await request(app).get(`/api/companies/${companyA}/audit-logs`).query({ action: "member." });
    expect(filtered.body.entries.map((entry: { action: string }) => entry.action)).toEqual(["member.role_changed"]);

    const first = await request(app).get(`/api/companies/${companyA}/audit-logs`).query({ limit: 1 });
    expect(first.body.entries).toHaveLength(1);
    expect(first.body.nextCursor).toBeTruthy();
    const second = await request(app).get(`/api/companies/${companyA}/audit-logs`).query({ limit: 1, before: first.body.nextCursor });
    expect(second.body.entries).toHaveLength(1);
    expect(second.body.entries[0].id).not.toBe(first.body.entries[0].id);
    expect(second.body.nextCursor).toBeNull();

    const bad = await request(app).get(`/api/companies/${companyA}/audit-logs`).query({ limit: 9999 });
    expect(bad.status).toBe(400);
  });

  it("answers 403 to members without audit:view and 404 to everyone outside the company", async () => {
    const operator = await request(appFor(db, member(users.operator, companyA, "operator"))).get(`/api/companies/${companyA}/audit-logs`);
    expect(operator.status).toBe(403);
    const viewer = await request(appFor(db, member(users.viewer, companyA, "viewer"))).get(`/api/companies/${companyA}/audit-logs`);
    expect(viewer.status).toBe(403);

    const outsider = await request(appFor(db, member(users.ownerB, companyB, "owner"))).get(`/api/companies/${companyA}/audit-logs`);
    expect(outsider.status).toBe(404);
    const unknownCompany = await request(appFor(db, member(users.owner, companyA, "owner"))).get(`/api/companies/${randomUUID()}/audit-logs`);
    expect(unknownCompany.status).toBe(404);
    expect(unknownCompany.body).toEqual(outsider.body);
    const malformed = await request(appFor(db, member(users.owner, companyA, "owner"))).get("/api/companies/not-a-uuid/audit-logs");
    expect(malformed.status).toBe(404);
  });

  it("keeps instance-level account events for instance admins only", async () => {
    const denied = await request(appFor(db, member(users.owner, companyA, "owner"))).get("/api/instance/audit-logs");
    expect(denied.status).toBe(403);
    const admin = await request(appFor(db, { ...member(users.owner, companyA, "owner"), isInstanceAdmin: true }))
      .get("/api/instance/audit-logs");
    expect(admin.status).toBe(200);
    expect(admin.body.entries.map((entry: { action: string; companyId: string | null }) => [entry.action, entry.companyId]))
      .toEqual([["auth.sign_in", null]]);
  });

  it("redacts credentials from audit details before they are stored", async () => {
    const pat = `glpat-${"x".repeat(20)}`;
    expect(redactAuditDetails({ token: pat, nested: { password: "hunter22", note: pat }, safe: "ok" }))
      .toEqual({ token: "[REDACTED]", nested: { password: "[REDACTED]", note: "[REDACTED]" }, safe: "ok" });
    await recordAuditEvent(db, {
      companyId: companyA, actorType: "user", actorUserId: users.owner, action: "credential.added",
      details: { apiKey: "sk-live-abcdefghijklmnopqrstuvwxyz", label: "GitLab" },
    });
    const rows = await db.select().from(auditLogs);
    const serialized = JSON.stringify(rows);
    expect(serialized).not.toContain("sk-live-abcdefghijklmnopqrstuvwxyz");
    expect(serialized).toContain("GitLab");
  });
});
