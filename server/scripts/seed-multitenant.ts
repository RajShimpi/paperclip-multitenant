/**
 * Multi-tenant demo seed (docs/MULTITENANT_PLAN.md §10): `pnpm db:seed:multitenant`.
 *
 * Creates one company, "Acme (demo)", with:
 * - admin@acme.test (owner), alice@acme.test and bob@acme.test (project members) and
 *   vera@acme.test (viewer), each with a random password printed once;
 * - projects P1 (Alice, Vera), P2 (Bob, Vera) and P3 (admin only);
 * - one agent per person, acting for that person, on that person's projects;
 * - a GitLab instance at https://gitlab.mock.invalid with fake, encrypted tokens for Alice and
 *   Bob (for exploring the UI; they reach no real server).
 *
 * The admin is not enrolled in two-factor authentication: the app asks them to set it up
 * at first sign-in, as it does for every owner and admin.
 *
 * Needs DATABASE_URL. Run it on the machine and Paperclip home the server uses: GitLab tokens
 * are encrypted with that instance's key. Refuses to run in production, or twice.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  agents,
  authAccounts,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  gitlabInstances,
  principalPermissionGrants,
  projectAccessMembers,
  projects,
  userGitlabCredentials,
} from "@paperclipai/db";
import { hashPasswordArgon2id } from "../src/auth/password-hash.js";
import { encryptCredential } from "../src/secrets/credential-envelope.js";
import { gitlabCredentialAad } from "../src/services/gitlab/gitlab-credentials.js";
import { grantsForHumanRole } from "../src/services/company-member-roles.js";

const COMPANY_NAME = "Acme (demo)";

async function main() {
  if (process.env.NODE_ENV === "production" && !process.argv.includes("--allow-production")) {
    throw new Error("Refusing to seed demo accounts in production (pass --allow-production to override)");
  }
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("Set DATABASE_URL to the Paperclip database");
  const db = createDb(url);
  try {
    const [existing] = await db.select({ id: companies.id }).from(companies).where(eq(companies.name, COMPANY_NAME));
    if (existing) {
      console.log(`"${COMPANY_NAME}" already exists (${existing.id}); nothing to do.`);
      return;
    }
    const companyId = randomUUID();
    const now = new Date();
    const people = {
      admin: { role: "owner", name: "Ada Admin" },
      alice: { role: "project_member", name: "Alice Developer" },
      bob: { role: "project_member", name: "Bob Developer" },
      vera: { role: "viewer", name: "Vera Viewer" },
    } as const;
    const ids = Object.fromEntries(Object.keys(people).map((key) => [key, `seed-${key}-${randomUUID()}`])) as Record<keyof typeof people, string>;
    const passwords = Object.fromEntries(Object.keys(people).map((key) => [key, randomBytes(12).toString("base64url")])) as Record<keyof typeof people, string>;
    const p = { p1: randomUUID(), p2: randomUUID(), p3: randomUUID() };

    await db.transaction(async (tx) => {
      await tx.insert(companies).values({ id: companyId, name: COMPANY_NAME, issuePrefix: `ACM${companyId.slice(0, 3).toUpperCase()}` } as typeof companies.$inferInsert);
      for (const [key, person] of Object.entries(people) as Array<[keyof typeof people, (typeof people)[keyof typeof people]]>) {
        const email = `${key}@acme.test`;
        await tx.insert(authUsers).values({ id: ids[key], name: person.name, email, emailVerified: true, createdAt: now, updatedAt: now });
        await tx.insert(authAccounts).values({
          id: randomUUID(), accountId: ids[key], providerId: "credential", userId: ids[key],
          password: await hashPasswordArgon2id(passwords[key]), createdAt: now, updatedAt: now,
        } as typeof authAccounts.$inferInsert);
        await tx.insert(companyMemberships).values({ companyId, principalType: "user", principalId: ids[key], status: "active", membershipRole: person.role });
      }
      await tx.insert(principalPermissionGrants).values(grantsForHumanRole("owner").map((grant) => ({
        companyId, principalType: "user", principalId: ids.admin, permissionKey: grant.permissionKey,
      })));
      await tx.insert(projects).values([
        { id: p.p1, companyId, name: "P1 — Storefront", status: "planned" },
        { id: p.p2, companyId, name: "P2 — Billing", status: "planned" },
        { id: p.p3, companyId, name: "P3 — Admin only", status: "planned" },
      ] as Array<typeof projects.$inferInsert>);
      const agentIds = { admin: randomUUID(), alice: randomUUID(), bob: randomUUID() };
      await tx.insert(agents).values([
        { id: agentIds.admin, companyId, name: "Admin's agent", actingUserId: ids.admin, createdByUserId: ids.admin },
        { id: agentIds.alice, companyId, name: "Alice's agent", actingUserId: ids.alice, createdByUserId: ids.alice },
        { id: agentIds.bob, companyId, name: "Bob's agent", actingUserId: ids.bob, createdByUserId: ids.bob },
      ] as Array<typeof agents.$inferInsert>);
      await tx.insert(projectAccessMembers).values([
        { companyId, projectId: p.p1, subjectType: "user", subjectId: ids.alice, role: "developer" },
        { companyId, projectId: p.p1, subjectType: "user", subjectId: ids.vera, role: "viewer" },
        { companyId, projectId: p.p2, subjectType: "user", subjectId: ids.bob, role: "developer" },
        { companyId, projectId: p.p2, subjectType: "user", subjectId: ids.vera, role: "viewer" },
        { companyId, projectId: p.p1, subjectType: "agent", subjectId: agentIds.alice },
        { companyId, projectId: p.p2, subjectType: "agent", subjectId: agentIds.bob },
      ]);
      const [instance] = await tx.insert(gitlabInstances).values({ companyId, baseUrl: "https://gitlab.mock.invalid", label: "GitLab (mock)", createdByUserId: ids.admin }).returning();
      for (const key of ["alice", "bob"] as const) {
        const token = `glpat-demo-${key}-${randomBytes(6).toString("hex")}`;
        await tx.insert(userGitlabCredentials).values({
          companyId, gitlabInstanceId: instance!.id, userId: ids[key], tokenLast4: token.slice(-4), status: "active",
          credentialCiphertext: encryptCredential(token, gitlabCredentialAad(companyId, instance!.id, ids[key])) as never,
        });
      }
    });

    console.log(`Created "${COMPANY_NAME}" (${companyId}). Sign in with (shown once):`);
    for (const key of Object.keys(people) as Array<keyof typeof people>) {
      console.log(`  ${`${key}@acme.test`.padEnd(18)} ${people[key].role.padEnd(15)} ${passwords[key]}`);
    }
    console.log("The admin is asked to set up two-factor authentication at first sign-in.");
  } finally {
    await db.$client.end({ timeout: 5 });
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
