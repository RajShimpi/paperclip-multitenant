/** `pnpm db:seed:multitenant` creates the demo company once, with working accounts. */
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { authAccounts, authUsers, companies, companyMemberships, createDb, projectAccessMembers, projects, userGitlabCredentials } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { verifyPasswordHash } from "../auth/password-hash.js";

const run = promisify(execFile);
const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

describeEmbeddedPostgres("multi-tenant demo seed", () => {
  let cleanup: (() => Promise<void>) | undefined;
  let db: ReturnType<typeof createDb> | undefined;
  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await cleanup?.();
  });

  it("creates the demo company, people, projects and credentials once", async () => {
    const started = await startEmbeddedPostgresTestDatabase("paperclip-seed-multitenant-");
    cleanup = started.cleanup;
    db = createDb(started.connectionString);
    const script = path.resolve(import.meta.dirname, "../../scripts/seed-multitenant.ts");
    const env = { ...process.env, DATABASE_URL: started.connectionString, NODE_ENV: "test" };
    const first = await run("pnpm", ["exec", "tsx", script], { cwd: path.resolve(import.meta.dirname, "../.."), env });
    const lines = first.stdout.split("\n").filter((line) => line.includes("@acme.test"));
    expect(lines).toHaveLength(4);

    const [company] = await db.select().from(companies).where(eq(companies.name, "Acme (demo)"));
    expect(company).toBeDefined();
    const memberships = await db.select().from(companyMemberships).where(eq(companyMemberships.companyId, company!.id));
    expect(memberships.map((row) => row.membershipRole).sort()).toEqual(["owner", "project_member", "project_member", "viewer"]);
    expect(await db.select().from(projects).where(eq(projects.companyId, company!.id))).toHaveLength(3);
    expect((await db.select().from(projectAccessMembers).where(eq(projectAccessMembers.companyId, company!.id))).length).toBe(6);
    const credentials = await db.select().from(userGitlabCredentials).where(eq(userGitlabCredentials.companyId, company!.id));
    expect(credentials).toHaveLength(2);
    expect(JSON.stringify(credentials)).not.toContain("glpat-demo");

    // The printed password signs in: it matches the stored argon2 hash.
    const [email, , password] = lines[1]!.trim().split(/\s+/);
    const [user] = await db.select().from(authUsers).where(eq(authUsers.email, email!));
    const [account] = await db.select().from(authAccounts).where(eq(authAccounts.userId, user!.id));
    expect(await verifyPasswordHash({ hash: account!.password!, password: password! })).toBe(true);

    const second = await run("pnpm", ["exec", "tsx", script], { cwd: path.resolve(import.meta.dirname, "../.."), env });
    expect(second.stdout).toContain("already exists");
    expect(await db.select().from(companies).where(eq(companies.name, "Acme (demo)"))).toHaveLength(1);
  }, 240_000);
});
