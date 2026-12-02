import { and, eq, inArray, isNotNull, isNull, lte, min, or } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  companyMemberships,
  gitlabAccessExclusions,
  gitlabInstances,
  gitlabProjectLinks,
  projectAccessMembers,
  userGitlabCredentials,
} from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { logActivity } from "../activity-log.js";
import { recordAuditEvent } from "../audit-logs.js";
import { ensureProjectAccessMember } from "../projects.js";
import { gitlabApiClient, GitlabApiError, type FetchLike } from "./gitlab-api.js";
import { resolveGitlabTokenForUser } from "./gitlab-credentials.js";

/**
 * GitLab-synced project access (docs/integrations/gitlab.md, "Access from GitLab").
 *
 * Each person's own GitLab token decides which GitLab-linked Paperclip projects they get:
 * - GitLab Maintainer/Owner → Project admin; Developer → Developer; Guest/Planner/Reporter/
 *   Security Manager → Viewer (decision of 2026-12-02);
 * - access granted by the sync (`source: "gitlab"`) is removed when GitLab access is gone;
 *   access a manager granted in Paperclip (`source: "manual"`) is never removed by the sync;
 * - a person the manager removed in Paperclip while GitLab still lets them in is listed in
 *   `gitlab_access_exclusions`, and the sync does not add them back.
 *
 * A GitLab outage changes nothing: only answers GitLab actually gave (member / not a member /
 * token refused) change access.
 */

export type ProjectRole = "project_admin" | "developer" | "viewer";

/** Daily re-check (decision of 2026-12-02: on token save, on "Sync now", and daily). */
export const GITLAB_ACCESS_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000;

export function projectRoleForGitlabLevel(level: number | null | undefined): ProjectRole | null {
  if (!level || level < 10) return null;
  if (level >= 40) return "project_admin";
  if (level >= 30) return "developer";
  return "viewer";
}

export function gitlabLevelForProjectRole(role: ProjectRole): number {
  return role === "project_admin" ? 40 : role === "developer" ? 30 : 20;
}

const ROLE_RANK: Record<ProjectRole, number> = { viewer: 0, developer: 1, project_admin: 2 };

export type UserSyncResult = {
  userId: string;
  status: "synced" | "no_token" | "gitlab_unavailable" | "not_member";
  added: string[];
  updated: string[];
  removed: string[];
};

type Links = Array<{ projectId: string; gitlabProjectId: number }>;

async function linksFor(db: Db, companyId: string, instanceId: string): Promise<Links> {
  return db.select({ projectId: gitlabProjectLinks.projectId, gitlabProjectId: gitlabProjectLinks.gitlabProjectId })
    .from(gitlabProjectLinks)
    .where(and(eq(gitlabProjectLinks.companyId, companyId), eq(gitlabProjectLinks.gitlabInstanceId, instanceId)));
}

async function applyAccess(db: Db, input: {
  companyId: string;
  userId: string;
  projectIds: string[];
  desired: Map<string, ProjectRole>;
}): Promise<Pick<UserSyncResult, "added" | "updated" | "removed">> {
  const result = { added: [] as string[], updated: [] as string[], removed: [] as string[] };
  if (input.projectIds.length === 0) return result;
  const existing = await db.select().from(projectAccessMembers).where(and(
    eq(projectAccessMembers.companyId, input.companyId),
    eq(projectAccessMembers.subjectType, "user"),
    eq(projectAccessMembers.subjectId, input.userId),
    inArray(projectAccessMembers.projectId, input.projectIds),
  ));
  const excluded = new Set((await db.select({ projectId: gitlabAccessExclusions.projectId }).from(gitlabAccessExclusions).where(and(
    eq(gitlabAccessExclusions.companyId, input.companyId),
    eq(gitlabAccessExclusions.userId, input.userId),
    inArray(gitlabAccessExclusions.projectId, input.projectIds),
  ))).map((row) => row.projectId));
  const byProject = new Map(existing.map((row) => [row.projectId, row]));
  for (const projectId of input.projectIds) {
    const want = excluded.has(projectId) ? null : input.desired.get(projectId) ?? null;
    const have = byProject.get(projectId);
    if (want && !have) {
      await ensureProjectAccessMember(db, { companyId: input.companyId, projectId, subjectType: "user", subjectId: input.userId, role: want, source: "gitlab" });
      result.added.push(projectId);
    } else if (want && have?.source === "gitlab" && have.role !== want) {
      await db.update(projectAccessMembers).set({ role: want }).where(eq(projectAccessMembers.id, have.id));
      result.updated.push(projectId);
    } else if (!want && have?.source === "gitlab") {
      await db.delete(projectAccessMembers).where(eq(projectAccessMembers.id, have.id));
      result.removed.push(projectId);
    }
  }
  return result;
}

async function recordChanges(db: Db, companyId: string, userId: string, changes: Pick<UserSyncResult, "added" | "updated" | "removed">) {
  for (const [kind, projectIds] of [["added", changes.added], ["role_changed", changes.updated], ["removed", changes.removed]] as const) {
    for (const projectId of projectIds) {
      await logActivity(db, {
        companyId, actorType: "system", actorId: "gitlab-access-sync",
        action: kind === "added" ? "project.access_member_added" : kind === "removed" ? "project.access_member_removed" : "project.access_member_role_changed",
        entityType: "project", entityId: projectId, details: { subjectType: "user", subjectId: userId, source: "gitlab" },
      });
      await recordAuditEvent(db, {
        companyId, actorType: "system", action: kind === "added" ? "project_member.added" : kind === "removed" ? "project_member.removed" : "project_member.role_changed",
        resourceType: "project", resourceId: projectId, details: { subjectId: userId, source: "gitlab_sync" },
      });
    }
  }
}

/** Re-check one person's GitLab access to every project linked to one instance. */
export async function syncGitlabAccessForUser(db: Db, input: {
  companyId: string;
  instanceId: string;
  userId: string;
  fetchImpl?: FetchLike;
  links?: Links;
}): Promise<UserSyncResult> {
  const links = input.links ?? await linksFor(db, input.companyId, input.instanceId);
  const projectIds = [...new Set(links.map((link) => link.projectId))];
  const [membership] = await db.select({ id: companyMemberships.id }).from(companyMemberships).where(and(
    eq(companyMemberships.companyId, input.companyId), eq(companyMemberships.principalType, "user"),
    eq(companyMemberships.principalId, input.userId), eq(companyMemberships.status, "active"),
  ));
  const base = { userId: input.userId, added: [] as string[], updated: [] as string[], removed: [] as string[] };
  if (!membership) return { ...base, status: "not_member" };
  const [instance] = await db.select().from(gitlabInstances).where(and(eq(gitlabInstances.id, input.instanceId), eq(gitlabInstances.companyId, input.companyId)));
  const resolved = instance ? await resolveGitlabTokenForUser(db, { companyId: input.companyId, instanceId: input.instanceId, userId: input.userId }) : null;
  const gitlabUserId = resolved?.credential.gitlabUserId ?? null;
  if (!instance || !resolved || !gitlabUserId) {
    // No usable token: GitLab cannot vouch for this person, so access that came from GitLab ends.
    const changes = await applyAccess(db, { companyId: input.companyId, userId: input.userId, projectIds, desired: new Map() });
    await recordChanges(db, input.companyId, input.userId, changes);
    return { ...base, ...changes, status: "no_token" };
  }
  const client = gitlabApiClient({ baseUrl: instance.baseUrl, token: resolved.token, fetchImpl: input.fetchImpl });
  const desired = new Map<string, ProjectRole>();
  for (const link of links) {
    let answer: Awaited<ReturnType<typeof client.effectiveMember>>;
    try {
      answer = await client.effectiveMember(link.gitlabProjectId, gitlabUserId);
    } catch (error) {
      if (error instanceof GitlabApiError) return { ...base, status: "gitlab_unavailable" };
      throw error;
    }
    if (answer.status === 429 || answer.status >= 500) return { ...base, status: "gitlab_unavailable" };
    const role = answer.status === 200 ? projectRoleForGitlabLevel(answer.data?.access_level) : null;
    if (!role) continue;
    const current = desired.get(link.projectId);
    if (!current || ROLE_RANK[role] > ROLE_RANK[current]) desired.set(link.projectId, role);
  }
  const changes = await applyAccess(db, { companyId: input.companyId, userId: input.userId, projectIds, desired });
  await recordChanges(db, input.companyId, input.userId, changes);
  return { ...base, ...changes, status: "synced" };
}

export type InstanceSyncResult = { instanceId: string; users: UserSyncResult[]; error: string | null };

/**
 * Re-check everyone for one instance: people with a token, and people who still hold access
 * from an earlier sync but have since removed their token.
 */
export async function syncGitlabAccessForInstance(db: Db, input: { companyId: string; instanceId: string; fetchImpl?: FetchLike }): Promise<InstanceSyncResult> {
  const links = await linksFor(db, input.companyId, input.instanceId);
  const projectIds = [...new Set(links.map((link) => link.projectId))];
  const withTokens = await db.select({ userId: userGitlabCredentials.userId }).from(userGitlabCredentials)
    .where(and(eq(userGitlabCredentials.companyId, input.companyId), eq(userGitlabCredentials.gitlabInstanceId, input.instanceId)));
  const fromSync = projectIds.length === 0 ? [] : await db.select({ userId: projectAccessMembers.subjectId }).from(projectAccessMembers).where(and(
    eq(projectAccessMembers.companyId, input.companyId), eq(projectAccessMembers.subjectType, "user"),
    eq(projectAccessMembers.source, "gitlab"), inArray(projectAccessMembers.projectId, projectIds),
  ));
  const userIds = [...new Set([...withTokens.map((row) => row.userId), ...fromSync.map((row) => row.userId)])];
  const users: UserSyncResult[] = [];
  for (const userId of userIds) {
    users.push(await syncGitlabAccessForUser(db, { ...input, userId, links }));
  }
  const unavailable = users.filter((user) => user.status === "gitlab_unavailable").length;
  const error = unavailable ? `GitLab did not answer for ${unavailable} ${unavailable === 1 ? "person" : "people"}; their access was left unchanged` : null;
  await db.update(gitlabInstances).set({
    accessSyncedAt: new Date(),
    nextAccessSyncAt: new Date(Date.now() + GITLAB_ACCESS_SYNC_INTERVAL_MS),
    accessSyncError: error,
    updatedAt: new Date(),
  }).where(and(eq(gitlabInstances.id, input.instanceId), eq(gitlabInstances.companyId, input.companyId)));
  return { instanceId: input.instanceId, users, error };
}

/**
 * The daily re-check, run by the delivery coordinator. Due: active instances whose next sync
 * time has passed, or that have never synced. The deadline is the earliest next sync time;
 * with no instance there is no deadline and no query until something changes.
 */
export function gitlabAccessSyncWorker(db: Db, options: { fetchImpl?: FetchLike } = {}) {
  let nextDeadline: number | null = null;
  const due = () => and(eq(gitlabInstances.status, "active"),
    or(isNull(gitlabInstances.nextAccessSyncAt), lte(gitlabInstances.nextAccessSyncAt, new Date())));
  async function refresh() {
    const [row] = await db.select({ at: min(gitlabInstances.nextAccessSyncAt) }).from(gitlabInstances)
      .where(and(eq(gitlabInstances.status, "active"), isNotNull(gitlabInstances.nextAccessSyncAt)));
    nextDeadline = row?.at instanceof Date ? row.at.getTime() : null;
  }
  return {
    async run(signal: AbortSignal) {
      const rows = await db.select({ id: gitlabInstances.id, companyId: gitlabInstances.companyId }).from(gitlabInstances).where(due()).limit(20);
      for (const row of rows) {
        if (signal.aborted) break;
        try {
          await syncGitlabAccessForInstance(db, { companyId: row.companyId, instanceId: row.id, fetchImpl: options.fetchImpl });
        } catch (error) {
          logger.warn({ err: error, instanceId: row.id }, "GitLab access sync failed");
          await db.update(gitlabInstances).set({
            nextAccessSyncAt: new Date(Date.now() + 60 * 60 * 1000),
            accessSyncError: error instanceof Error ? error.message.slice(0, 300) : "GitLab access sync failed",
          }).where(eq(gitlabInstances.id, row.id));
        }
      }
      await refresh();
    },
    async hasPending() {
      const [row] = await db.select({ id: gitlabInstances.id }).from(gitlabInstances).where(due()).limit(1);
      return Boolean(row);
    },
    nextRunAt: () => nextDeadline,
  };
}
