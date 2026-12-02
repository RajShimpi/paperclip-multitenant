import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import {
  DEFAULT_ORG_ROLE_MATRIX,
  DEFAULT_PROJECT_ROLE_MATRIX,
  PERMISSION_KEYS,
  PROJECT_PERMISSION_KEYS,
  isRoleLivePermissionKey,
} from "@paperclipai/shared";
import { applyPendingMigrations, createDb, type Db } from "./client.js";
import { rollbackMigrations } from "./migration-rollback.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./test-embedded-postgres.js";
import { auditLogs } from "./schema/audit_logs.js";
import { companies } from "./schema/companies.js";
import { tenantRlsAvailable, withTenantContext } from "./tenant-context.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

function rows<T>(result: unknown): T[] {
  return (Array.isArray(result) ? result : (result as { rows?: T[] }).rows ?? []) as T[];
}

describeEmbeddedPostgres("access role seed and tenant row-level security", () => {
  let db: Db;
  let connectionString = "";
  let cleanup: (() => Promise<void>) | undefined;

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await cleanup?.();
  });

  async function database() {
    if (db) return db;
    const started = await startEmbeddedPostgresTestDatabase("paperclip-db-tenant-rls-");
    cleanup = started.cleanup;
    connectionString = started.connectionString;
    db = createDb(started.connectionString);
    return db;
  }

  it("seeds the system role matrix exactly as @paperclipai/shared defines it", async () => {
    const client = await database();
    const seeded = rows<{ scope: string; role_key: string; permission_key: string }>(await client.execute(sql`
      select r.scope, r.key as role_key, rp.permission_key
      from access_role_permissions rp join access_roles r on r.id = rp.role_id
      where r.company_id is null`));
    const actual = seeded.map((row) => `${row.scope}/${row.role_key}/${row.permission_key}`).sort();
    const expected = [
      ...Object.entries(DEFAULT_ORG_ROLE_MATRIX).flatMap(([role, def]) => def.permissions.map((key) => `org/${role}/${key}`)),
      ...Object.entries(DEFAULT_PROJECT_ROLE_MATRIX).flatMap(([role, def]) => def.permissions.map((key) => `project/${role}/${key}`)),
    ].sort();
    expect(actual).toEqual(expected);

    const permissions = rows<{ key: string; scope: string; grant_mode: string }>(
      await client.execute(sql`select key, scope, grant_mode from access_permissions`),
    );
    expect(permissions.map((row) => row.key).sort()).toEqual([...PERMISSION_KEYS, ...PROJECT_PERMISSION_KEYS].sort());
    for (const row of permissions) {
      const expectedMode = row.scope === "project" || isRoleLivePermissionKey(row.key) ? "role_live" : "materialized";
      expect(row.grant_mode, row.key).toBe(expectedMode);
    }

    const ceilings = rows<{ key: string; project_ceiling: string | null }>(await client.execute(sql`
      select key, project_ceiling from access_roles where company_id is null and scope = 'org'`));
    expect(Object.fromEntries(ceilings.map((row) => [row.key, row.project_ceiling]))).toEqual(
      Object.fromEntries(Object.entries(DEFAULT_ORG_ROLE_MATRIX).map(([role, def]) => [role, def.projectCeiling])),
    );
  }, 60_000);

  it("limits audit_logs to the current company under the tenant role, and leaves other roles unchanged", async () => {
    const client = await database();
    expect(await tenantRlsAvailable(client)).toBe(true);

    const companyA = randomUUID();
    const companyB = randomUUID();
    await client.insert(companies).values([
      { id: companyA, name: "Tenant A", issuePrefix: `TA${companyA.slice(0, 4).toUpperCase()}` },
      { id: companyB, name: "Tenant B", issuePrefix: `TB${companyB.slice(0, 4).toUpperCase()}` },
    ] as Array<typeof companies.$inferInsert>);
    await client.insert(auditLogs).values([
      { companyId: companyA, actorType: "system", action: "test.a" },
      { companyId: companyB, actorType: "system", action: "test.b" },
    ]);

    // The server's own connection (not the tenant role) still sees both rows.
    const unrestricted = await client.select({ action: auditLogs.action }).from(auditLogs)
      .where(sql`${auditLogs.action} like 'test.%'`);
    expect(unrestricted.map((row) => row.action).sort()).toEqual(["test.a", "test.b"]);

    const seenByA = await withTenantContext(client, { companyId: companyA, userId: "user-a" }, async (tx) => {
      const role = rows<{ current_user: string }>(await tx.execute(sql`select current_user`));
      expect(role[0]?.current_user).toBe("paperclip_tenant");
      // Even an unfiltered query cannot reach company B's row.
      return tx.select({ action: auditLogs.action, companyId: auditLogs.companyId }).from(auditLogs);
    }, { mode: "enforce" });
    expect(seenByA.map((row) => row.action)).toEqual(["test.a"]);

    const crossWrite = await withTenantContext(client, { companyId: companyA }, async (tx) => {
      await tx.insert(auditLogs).values({ companyId: companyB, actorType: "system", action: "test.cross" });
    }, { mode: "enforce" }).then(() => null, (error: unknown) => error as Error & { cause?: Error });
    expect(crossWrite).not.toBeNull();
    expect(String(crossWrite?.cause?.message ?? crossWrite?.message)).toMatch(/row-level security/i);

    // The role switch and settings are transaction-local.
    const after = rows<{ current_user: string; org: string | null }>(await client.execute(
      sql`select current_user, nullif(current_setting('app.current_org_id', true), '') as org`,
    ));
    expect(after[0]?.current_user).not.toBe("paperclip_tenant");
    expect(after[0]?.org).toBeNull();
  }, 60_000);

  it("isolates the core company tables under the tenant role, and closes tables without a company", async () => {
    const client = await database();
    const companyA = randomUUID();
    const companyB = randomUUID();
    await client.execute(sql`insert into companies (id, name, issue_prefix) values
      (${companyA}, 'Core A', ${`CA${companyA.slice(0, 4).toUpperCase()}`}), (${companyB}, 'Core B', ${`CB${companyB.slice(0, 4).toUpperCase()}`})`);
    await client.execute(sql`insert into projects (id, company_id, name, status) values
      (${randomUUID()}, ${companyA}, 'A project', 'planned'), (${randomUUID()}, ${companyB}, 'B project', 'planned')`);
    await client.execute(sql`insert into issues (id, company_id, title, status, priority) values
      (${randomUUID()}, ${companyA}, 'A task', 'todo', 'medium'), (${randomUUID()}, ${companyB}, 'B task', 'todo', 'medium')`);
    await client.execute(sql`insert into "user" (id, name, email, email_verified, created_at, updated_at)
      values (${`rls-user-${companyA}`}, 'Rls User', ${`rls-${companyA}@example.test`}, false, now(), now())`);

    const seen = await withTenantContext(client, { companyId: companyA }, async (tx) => ({
      companies: rows<{ name: string }>(await tx.execute(sql`select name from companies where name like 'Core %'`)).map((row) => row.name),
      projects: rows<{ name: string }>(await tx.execute(sql`select name from projects where name like '_ project'`)).map((row) => row.name),
      issues: rows<{ title: string }>(await tx.execute(sql`select title from issues where title like '_ task'`)).map((row) => row.title),
      userNames: rows<{ name: string }>(await tx.execute(sql`select id, name from "user" where id = ${`rls-user-${companyA}`}`)).map((row) => row.name),
    }), { mode: "enforce" });
    expect(seen).toEqual({ companies: ["Core A"], projects: ["A project"], issues: ["A task"], userNames: ["Rls User"] });

    const denied = async (statement: ReturnType<typeof sql>) => withTenantContext(client, { companyId: companyA }, (tx) => tx.execute(statement), { mode: "enforce" })
      .then(() => "allowed", (error: unknown) => String((error as { cause?: Error }).cause?.message ?? (error as Error).message));
    expect(await denied(sql`select email from "user" limit 1`)).toMatch(/permission denied/i);
    expect(await denied(sql`select * from session limit 1`)).toMatch(/permission denied/i);
    expect(await denied(sql`select * from account limit 1`)).toMatch(/permission denied/i);
    expect(await denied(sql`insert into projects (id, company_id, name, status) values (${randomUUID()}, ${companyB}, 'smuggled', 'planned')`)).toMatch(/row-level security/i);
    expect(await denied(sql`update issues set title = 'hijacked' where company_id = ${companyB}`)).toBe("allowed");
    const bTitles = rows<{ title: string }>(await client.execute(sql`select title from issues where company_id = ${companyB}`));
    expect(bTitles.map((row) => row.title)).toEqual(["B task"]);

    // Every table with a company_id column has row-level security (new tables need a migration).
    const missing = rows<{ table_name: string }>(await client.execute(sql`
      select c.relname as table_name from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      join pg_attribute a on a.attrelid = c.oid and a.attname = 'company_id' and not a.attisdropped
      where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relispartition and not c.relrowsecurity`));
    expect(missing.map((row) => row.table_name)).toEqual([]);
  }, 90_000);

  it("rejects a non-UUID company id before touching the database", async () => {
    const client = await database();
    await expect(withTenantContext(client, { companyId: "' or 1=1 --" }, async () => 1)).rejects.toThrow(/company UUID/);
  }, 30_000);
  it("assigns existing viewers to open projects when 0515 applies, and leaves legacy member rows alone", async () => {
    const client = await database();
    expect((await rollbackMigrations(connectionString, "0515_project_scoped_roles_backfill")).rolledBack)
      .toEqual([
        "0527_overconfident_agent_zero",
        "0526_wandering_genesis",
        "0525_equal_zemo",
        "0524_core_tenant_rls",
        "0523_nebulous_spitfire",
        "0522_integrations_rls",
        "0521_smiling_steel_serpent",
        "0520_silly_chamber",
        "0519_chief_christian_walker",
        "0518_gitlab_rls",
        "0517_cloudy_warbound",
        "0516_skill_access_trigger_update_guard",
        "0515_project_scoped_roles_backfill",
      ]);
    const companyId = randomUUID();
    await client.insert(companies).values({ id: companyId, name: "Legacy", issuePrefix: `L${companyId.slice(0, 5).toUpperCase()}` } as typeof companies.$inferInsert);
    const openProject = randomUUID();
    const privateProject = randomUUID();
    await client.execute(sql`insert into projects (id, company_id, name, status, visibility) values
      (${openProject}, ${companyId}, 'Open', 'planned', 'open'),
      (${privateProject}, ${companyId}, 'Private', 'planned', 'private')`);
    await client.execute(sql`insert into company_memberships (company_id, principal_type, principal_id, status, membership_role) values
      (${companyId}, 'user', 'legacy-member', 'active', 'member'),
      (${companyId}, 'agent', ${randomUUID()}, 'active', 'member'),
      (${companyId}, 'user', 'legacy-viewer', 'active', 'viewer')`);
    await client.execute(sql`insert into invites (company_id, token_hash, expires_at, defaults_payload) values
      (${companyId}, ${`hash-${randomUUID()}`}, now() + interval '1 day', '{"human":{"role":"member"}}'::jsonb)`);

    await applyPendingMigrations(connectionString);

    const memberships = rows<{ principal_type: string; principal_id: string; membership_role: string }>(await client.execute(
      sql`select principal_type, principal_id, membership_role from company_memberships where company_id = ${companyId}`,
    ));
    // The stored legacy 'member' value keeps meaning operator; it is not rewritten.
    expect(memberships.find((row) => row.principal_id === "legacy-member")?.membership_role).toBe("member");
    expect(memberships.find((row) => row.principal_type === "agent")?.membership_role).toBe("member");
    const invite = rows<{ role: string }>(await client.execute(
      sql`select defaults_payload -> 'human' ->> 'role' as role from invites where company_id = ${companyId}`,
    ));
    expect(invite[0]?.role).toBe("member");
    const viewerProjects = rows<{ project_id: string; role: string }>(await client.execute(
      sql`select project_id, role from project_access_members where company_id = ${companyId} and subject_id = 'legacy-viewer'`,
    ));
    expect(viewerProjects).toEqual([{ project_id: openProject, role: "viewer" }]);
  }, 120_000);

  // Runs last: it rolls the schema back and forward again.
  it("rolls 0512 and 0513 back with their down scripts, then re-applies them", async () => {
    const client = await database();
    const exists = async (name: string) =>
      rows<{ present: boolean }>(await client.execute(sql`select to_regclass(${name}) is not null as present`))[0]?.present;

    const result = await rollbackMigrations(connectionString, "0512_equal_midnight");
    expect(result.rolledBack).toEqual([
      "0527_overconfident_agent_zero",
      "0526_wandering_genesis",
      "0525_equal_zemo",
      "0524_core_tenant_rls",
      "0523_nebulous_spitfire",
      "0522_integrations_rls",
      "0521_smiling_steel_serpent",
      "0520_silly_chamber",
      "0519_chief_christian_walker",
      "0518_gitlab_rls",
      "0517_cloudy_warbound",
      "0516_skill_access_trigger_update_guard",
      "0515_project_scoped_roles_backfill",
      "0514_graceful_the_hand",
      "0513_tenant_rls_plumbing",
      "0512_equal_midnight",
    ]);
    for (const table of ["public.audit_logs", "public.access_roles", "public.two_factor", "public.auth_login_throttle"]) {
      expect(await exists(table), table).toBe(false);
    }
    const column = rows<{ n: number }>(await client.execute(sql`select count(*)::int as n from information_schema.columns
      where table_name = 'user' and column_name = 'two_factor_enabled'`));
    expect(column[0]?.n).toBe(0);

    await applyPendingMigrations(connectionString);
    expect(await exists("public.audit_logs")).toBe(true);
    const seeded = rows<{ n: number }>(await client.execute(sql`select count(*)::int as n from access_role_permissions`));
    expect(seeded[0]?.n).toBeGreaterThan(0);
  }, 120_000);
});
