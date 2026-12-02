import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { gitlabAccessExclusions, gitlabInstances, gitlabProjectLinks, userGitlabCredentials } from "@paperclipai/db";
import { gitlabApiClient, GitlabApiError, type FetchLike } from "./gitlab-api.js";
import { resolveGitlabTokenForUser } from "./gitlab-credentials.js";
import { gitlabLevelForProjectRole, type ProjectRole } from "./gitlab-access-sync.js";

/**
 * A manager's member changes on a GitLab-linked project, applied in GitLab too (decision of
 * 2026-12-02: assigning in Paperclip also adds the person in GitLab). GitLab calls use the
 * manager's own token, so GitLab enforces that the manager may manage members (Maintainer).
 */

export class GitlabWritethroughError extends Error {
  constructor(message: string, readonly code: string) {
    super(message);
    this.name = "GitlabWritethroughError";
  }
}

type LinkWithInstance = { gitlabProjectId: number; pathWithNamespace: string; instanceId: string; baseUrl: string };

export async function gitlabLinksForProject(db: Pick<Db, "select">, companyId: string, projectId: string): Promise<LinkWithInstance[]> {
  return db.select({
    gitlabProjectId: gitlabProjectLinks.gitlabProjectId, pathWithNamespace: gitlabProjectLinks.pathWithNamespace,
    instanceId: gitlabInstances.id, baseUrl: gitlabInstances.baseUrl,
  }).from(gitlabProjectLinks).innerJoin(gitlabInstances, eq(gitlabInstances.id, gitlabProjectLinks.gitlabInstanceId))
    .where(and(eq(gitlabProjectLinks.companyId, companyId), eq(gitlabProjectLinks.projectId, projectId)));
}

async function clients(db: Db, input: { companyId: string; actorUserId: string; targetUserId: string; link: LinkWithInstance; fetchImpl?: FetchLike }) {
  const manager = await resolveGitlabTokenForUser(db, { companyId: input.companyId, instanceId: input.link.instanceId, userId: input.actorUserId });
  if (!manager) throw new GitlabWritethroughError("Connect your own GitLab account first: GitLab access is granted with your token", "gitlab_actor_not_connected");
  const [target] = await db.select({ gitlabUserId: userGitlabCredentials.gitlabUserId }).from(userGitlabCredentials).where(and(
    eq(userGitlabCredentials.companyId, input.companyId), eq(userGitlabCredentials.gitlabInstanceId, input.link.instanceId),
    eq(userGitlabCredentials.userId, input.targetUserId),
  ));
  if (!target?.gitlabUserId) {
    throw new GitlabWritethroughError("This person has not connected GitLab yet. Ask them to save their GitLab token, or add them in Paperclip only", "gitlab_target_not_connected");
  }
  return { client: gitlabApiClient({ baseUrl: input.link.baseUrl, token: manager.token, fetchImpl: input.fetchImpl }), gitlabUserId: target.gitlabUserId };
}

function refused(status: number, link: LinkWithInstance): never {
  if (status === 403 || status === 401) {
    throw new GitlabWritethroughError(`You need Maintainer access on GitLab project ${link.pathWithNamespace} to manage its members`, "gitlab_actor_not_maintainer");
  }
  throw new GitlabWritethroughError(`GitLab refused the change on ${link.pathWithNamespace} (${status})`, "gitlab_refused");
}

/** Give the person at least `role` in every GitLab project linked to the Paperclip project. */
export async function grantGitlabAccess(db: Db, input: {
  companyId: string; projectId: string; actorUserId: string; targetUserId: string; role: ProjectRole; fetchImpl?: FetchLike;
}): Promise<{ warnings: string[] }> {
  const warnings: string[] = [];
  const level = gitlabLevelForProjectRole(input.role);
  for (const link of await gitlabLinksForProject(db, input.companyId, input.projectId)) {
    const { client, gitlabUserId } = await clients(db, { ...input, link });
    try {
      const added = await client.addMember(link.gitlabProjectId, gitlabUserId, level);
      if (added.status === 201 || added.status === 200) continue;
      if (added.status === 409) {
        // Already a member: raise a direct membership that is lower than the chosen role.
        const current = await client.effectiveMember(link.gitlabProjectId, gitlabUserId);
        if (current.status === 200 && (current.data?.access_level ?? 0) >= level) continue;
        const edited = await client.editMember(link.gitlabProjectId, gitlabUserId, level);
        if (edited.status === 200) continue;
        warnings.push(`${link.pathWithNamespace}: the access comes from a GitLab group and could not be changed here`);
        continue;
      }
      refused(added.status, link);
    } catch (error) {
      if (error instanceof GitlabApiError) throw new GitlabWritethroughError(error.message, "gitlab_unavailable");
      throw error;
    }
  }
  return { warnings };
}

/** Set the person's direct GitLab membership to match a new project role. */
export async function changeGitlabAccess(db: Db, input: {
  companyId: string; projectId: string; actorUserId: string; targetUserId: string; role: ProjectRole; fetchImpl?: FetchLike;
}): Promise<{ warnings: string[] }> {
  const warnings: string[] = [];
  const level = gitlabLevelForProjectRole(input.role);
  for (const link of await gitlabLinksForProject(db, input.companyId, input.projectId)) {
    const { client, gitlabUserId } = await clients(db, { ...input, link });
    try {
      const edited = await client.editMember(link.gitlabProjectId, gitlabUserId, level);
      if (edited.status === 200) continue;
      if (edited.status === 404) {
        const added = await client.addMember(link.gitlabProjectId, gitlabUserId, level);
        if (added.status === 201 || added.status === 200) continue;
        if (added.status === 409) { warnings.push(`${link.pathWithNamespace}: the access comes from a GitLab group and could not be changed here`); continue; }
        refused(added.status, link);
      }
      refused(edited.status, link);
    } catch (error) {
      if (error instanceof GitlabApiError) throw new GitlabWritethroughError(error.message, "gitlab_unavailable");
      throw error;
    }
  }
  return { warnings };
}

/**
 * Remove the person's direct GitLab membership. Access inherited from a GitLab group cannot be
 * removed per project; in that case (or when GitLab is skipped) the person is excluded from
 * the access sync so Paperclip does not give the project back.
 */
export async function revokeGitlabAccess(db: Db, input: {
  companyId: string; projectId: string; actorUserId: string; targetUserId: string; inGitlab: boolean; fetchImpl?: FetchLike;
}): Promise<{ warnings: string[]; excluded: boolean }> {
  const links = await gitlabLinksForProject(db, input.companyId, input.projectId);
  const warnings: string[] = [];
  let stillHasAccess = !input.inGitlab && links.length > 0;
  if (input.inGitlab) {
    for (const link of links) {
      let handles: Awaited<ReturnType<typeof clients>>;
      try {
        handles = await clients(db, { ...input, link });
      } catch (error) {
        if (error instanceof GitlabWritethroughError && error.code === "gitlab_target_not_connected") continue; // Not a GitLab user here.
        throw error;
      }
      try {
        const removed = await handles.client.removeMember(link.gitlabProjectId, handles.gitlabUserId);
        if (removed.status !== 204 && removed.status !== 200 && removed.status !== 404) refused(removed.status, link);
        const after = await handles.client.effectiveMember(link.gitlabProjectId, handles.gitlabUserId);
        if (after.status === 200) {
          stillHasAccess = true;
          warnings.push(`${link.pathWithNamespace}: the person still has access through a GitLab group; removed in Paperclip only`);
        }
      } catch (error) {
        if (error instanceof GitlabApiError) throw new GitlabWritethroughError(error.message, "gitlab_unavailable");
        throw error;
      }
    }
  }
  if (stillHasAccess) {
    await db.insert(gitlabAccessExclusions).values({ companyId: input.companyId, projectId: input.projectId, userId: input.targetUserId, createdByUserId: input.actorUserId })
      .onConflictDoNothing();
  }
  return { warnings, excluded: stillHasAccess };
}

/** A manager adding the person again lifts an earlier exclusion. */
export async function clearGitlabAccessExclusion(db: Db, input: { companyId: string; projectId: string; userId: string }) {
  await db.delete(gitlabAccessExclusions).where(and(
    eq(gitlabAccessExclusions.companyId, input.companyId), eq(gitlabAccessExclusions.projectId, input.projectId),
    eq(gitlabAccessExclusions.userId, input.userId),
  ));
}
