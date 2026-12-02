import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { inviteProjectAssignments, projectAccessMembers, projects } from "@paperclipai/db";
import type { HumanCompanyMembershipRole, ProjectAccessRoleKey } from "@paperclipai/shared";
import { forbidden, unprocessable } from "../errors.js";
import { projectRolePermits, resolveUserProjectRole } from "./project-roles.js";

/**
 * Invites bound to an email address and to specific projects (Phase 3,
 * docs/MULTITENANT_PLAN.md §4).
 *
 * - Someone with company `users:invite` may invite to any company project with any
 *   role their own permissions allow (the existing escalation checks still apply).
 * - A project admin without `users:invite` may invite people only as `member` or
 *   `viewer`, only to projects where they hold `project:invite`, and only by email.
 * - On accept, the account email must match the invite email, and the
 *   assignments become `project_access_members` rows.
 */

export type InviteProjectAssignmentInput = { projectId: string; role: ProjectAccessRoleKey };

export const INVITE_TTL_HOURS_DEFAULT = 7 * 24;

export function inviteTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.PAPERCLIP_INVITE_TTL_HOURS?.trim();
  if (!raw) return INVITE_TTL_HOURS_DEFAULT * 3_600_000;
  const hours = Number(raw);
  if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 90) {
    throw new Error("PAPERCLIP_INVITE_TTL_HOURS must be a number of hours between 0 and 2160");
  }
  return Math.round(hours * 3_600_000);
}

export function normalizeInviteEmail(email: string | null | undefined): string | null {
  const trimmed = email?.trim().toLowerCase();
  return trimmed ? trimmed : null;
}

/** Whether a signed-in account may accept an invite bound to `inviteEmail`. */
export function inviteEmailMatches(inviteEmail: string | null | undefined, accountEmail: string | null | undefined): boolean {
  const bound = normalizeInviteEmail(inviteEmail);
  if (!bound) return true;
  const account = normalizeInviteEmail(accountEmail);
  return account !== null && account === bound;
}

/** Fails with 422 unless every project exists in the company. Returns de-duplicated assignments. */
export async function validateInviteProjects(
  db: Pick<Db, "select">,
  companyId: string,
  assignments: readonly InviteProjectAssignmentInput[],
): Promise<InviteProjectAssignmentInput[]> {
  const byProject = new Map<string, InviteProjectAssignmentInput>();
  for (const assignment of assignments) byProject.set(assignment.projectId, assignment);
  const unique = [...byProject.values()];
  if (unique.length === 0) return unique;
  const found = await db
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.companyId, companyId), inArray(projects.id, unique.map((entry) => entry.projectId))));
  if (found.length !== unique.length) {
    // The same answer for "no such project" and "another company's project".
    throw unprocessable("Every invited project must belong to this company");
  }
  return unique;
}

/** Validates the email / role / project combination of an invite request. */
export function assertInviteShape(input: {
  allowedJoinTypes: "human" | "agent" | "both";
  humanRole: HumanCompanyMembershipRole | null;
  email: string | null;
  projects: readonly InviteProjectAssignmentInput[];
}) {
  if (input.allowedJoinTypes === "agent" && (input.email || input.projects.length > 0)) {
    throw unprocessable("Agent-only invites cannot carry an email address or project assignments");
  }
  if (input.projects.length > 0 && input.allowedJoinTypes !== "human" && !input.humanRole) {
    throw unprocessable("Project assignments need a human invite role");
  }
  // A project-scoped role invited without projects sees nothing until someone
  // assigns them; that is allowed (link invites keep working), not an error.
}

/**
 * Authorizes an invite for someone without company `users:invite`: a project admin
 * inviting members or viewers to projects they administer. Throws 403 otherwise.
 */
export async function assertProjectAdminMayInvite(
  db: Pick<Db, "select">,
  input: {
    companyId: string;
    userId: string | null | undefined;
    humanRole: HumanCompanyMembershipRole | null;
    email: string | null;
    projects: readonly InviteProjectAssignmentInput[];
  },
) {
  if (!input.userId) throw forbidden("Permission denied");
  if (input.humanRole !== "project_member" && input.humanRole !== "viewer") {
    throw forbidden("Project admins can invite people only as members or viewers");
  }
  if (!input.email || input.projects.length === 0) {
    throw forbidden("Project admins can invite only by email, to their own projects");
  }
  for (const assignment of input.projects) {
    if (assignment.role === "project_admin") throw forbidden("Project admins cannot invite other project admins");
    // Only project-scoped roles use this path. Company-wide roles invite through
    // users:invite, so revoking that grant cannot be bypassed here.
    const resolution = await resolveUserProjectRole(db, {
      companyId: input.companyId, projectId: assignment.projectId, userId: input.userId,
    });
    if (!resolution.projectScoped || !(await projectRolePermits(db, resolution.projectRole, "project:invite"))) {
      throw forbidden("You can invite people only to projects you administer");
    }
  }
}

export async function saveInviteProjectAssignments(
  db: Pick<Db, "insert">,
  input: { companyId: string; inviteId: string; projects: readonly InviteProjectAssignmentInput[] },
) {
  if (input.projects.length === 0) return;
  await db.insert(inviteProjectAssignments).values(input.projects.map((assignment) => ({
    companyId: input.companyId,
    inviteId: input.inviteId,
    projectId: assignment.projectId,
    projectRole: assignment.role,
  }))).onConflictDoNothing();
}

export async function loadInviteProjectAssignments(db: Pick<Db, "select">, inviteIds: readonly string[]) {
  if (inviteIds.length === 0) return new Map<string, InviteProjectAssignmentInput[]>();
  const rows = await db
    .select({
      inviteId: inviteProjectAssignments.inviteId,
      projectId: inviteProjectAssignments.projectId,
      role: inviteProjectAssignments.projectRole,
    })
    .from(inviteProjectAssignments)
    .where(inArray(inviteProjectAssignments.inviteId, [...inviteIds]));
  const byInvite = new Map<string, InviteProjectAssignmentInput[]>();
  for (const row of rows) {
    const list = byInvite.get(row.inviteId) ?? [];
    list.push({ projectId: row.projectId, role: row.role as ProjectAccessRoleKey });
    byInvite.set(row.inviteId, list);
  }
  return byInvite;
}

/**
 * Gives an accepting person the invite's projects. An existing row keeps the
 * higher of its role and the invited role, so accepting never demotes someone.
 */
export async function applyInviteProjectAssignments(
  db: Db,
  input: { companyId: string; inviteId: string; userId: string },
): Promise<InviteProjectAssignmentInput[]> {
  const assignments = (await loadInviteProjectAssignments(db, [input.inviteId])).get(input.inviteId) ?? [];
  const rank: Record<ProjectAccessRoleKey, number> = { viewer: 0, developer: 1, project_admin: 2 };
  for (const assignment of assignments) {
    const existing = await db
      .select({ id: projectAccessMembers.id, role: projectAccessMembers.role })
      .from(projectAccessMembers)
      .where(and(
        eq(projectAccessMembers.projectId, assignment.projectId),
        eq(projectAccessMembers.subjectType, "user"),
        eq(projectAccessMembers.subjectId, input.userId),
      ))
      .then((rows) => rows[0] ?? null);
    if (!existing) {
      await db.insert(projectAccessMembers).values({
        companyId: input.companyId,
        projectId: assignment.projectId,
        subjectType: "user",
        subjectId: input.userId,
        role: assignment.role,
      }).onConflictDoNothing();
      continue;
    }
    const current = (existing.role as ProjectAccessRoleKey | null) ?? "developer";
    if (rank[assignment.role] > rank[current]) {
      await db.update(projectAccessMembers).set({ role: assignment.role }).where(eq(projectAccessMembers.id, existing.id));
    }
  }
  return assignments;
}
