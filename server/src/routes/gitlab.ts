import { Router, type Request } from "express";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "@paperclipai/db";
import { gitlabInstances, gitlabProjectLinks, gitlabWebhookDeliveries, projects } from "@paperclipai/db";
import { conflict, forbidden, notFound, unprocessable } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { logger } from "../middleware/logger.js";
import { logActivity } from "../services/activity-log.js";
import { recordAuditEvent, recordRequestAuditEvent } from "../services/audit-logs.js";
import { authorizationService } from "../services/authorization.js";
import { gitlabApiClient, GitlabApiError, GITLAB_REQUIRED_ACCESS_LEVEL, normalizeGitlabBaseUrl, type FetchLike } from "../services/gitlab/gitlab-api.js";
import {
  deleteUserGitlabCredential,
  getUserGitlabCredential,
  gitlabProjectIdsForUser,
  loadGitlabInstance,
  resolveGitlabTokenForUser,
  revalidateUserGitlabCredential,
  saveUserGitlabCredential,
  toCredentialStatus,
} from "../services/gitlab/gitlab-credentials.js";
import { generateGitlabWebhookSecrets, verifyGitlabWebhook } from "../services/gitlab/gitlab-webhooks.js";
import { syncGitlabAccessForInstance, syncGitlabAccessForUser } from "../services/gitlab/gitlab-access-sync.js";
import { projectService } from "../services/projects.js";
import { userHasProjectPermission } from "../services/project-roles.js";
import { decryptCredential, encryptCredential } from "../secrets/credential-envelope.js";
import { assertCan, assertCompanyAccess, getAccessibleResource } from "./authz.js";

/**
 * GitLab per-person access (docs/MULTITENANT_PLAN.md §5).
 *
 * Company:  GET/POST /companies/:companyId/gitlab/instances, DELETE …/:instanceId (integrations:manage)
 * Person:   GET /companies/:companyId/gitlab/me, PUT/DELETE …/instances/:instanceId/credential,
 *           POST …/credential/validate, GET …/instances/:instanceId/projects (browse with own token)
 * Project:  GET/POST /projects/:id/gitlab-links, DELETE …/:linkId
 * Webhook:  POST /gitlab/webhooks/:linkId (signature or secret token, no session)
 *
 * Tokens are accepted only in request bodies and never returned; responses carry
 * `tokenLast4` and validation status only.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const tokenSchema = z.string().trim().min(8).max(512);
const createInstanceSchema = z.object({
  baseUrl: z.string().trim().min(1).max(500),
  label: z.string().trim().min(1).max(120).optional(),
  token: tokenSchema,
}).strict();
const saveCredentialSchema = z.object({ token: tokenSchema }).strict();
const createLinkSchema = z.object({
  gitlabInstanceId: z.string().uuid(),
  gitlabProjectId: z.number().int().positive(),
  createWebhook: z.boolean().optional(),
}).strict();

export type GitlabRouteOptions = {
  /** Public base URL GitLab delivers webhooks to; webhooks are skipped without one. */
  publicBaseUrl?: string | null;
  fetchImpl?: FetchLike;
};

type WebhookSecretsPlain = { signingKey: string | null; secretToken: string };

function webhookSecretAad(companyId: string, linkId: string) {
  return `gitlab-webhook:v1:${companyId}:${linkId}`;
}

function boardUserId(req: Request): string {
  if (req.actor.type !== "board" || !req.actor.userId) throw forbidden("A signed-in person is required");
  return req.actor.userId;
}

function gitlabEventKind(eventName: string): string {
  const map: Record<string, string> = {
    "Push Hook": "push", "Tag Push Hook": "tag_push", "Merge Request Hook": "merge_request",
    "Issue Hook": "issue", "Note Hook": "note", "Pipeline Hook": "pipeline", "Job Hook": "job",
  };
  return map[eventName] ?? "other";
}

function webhookSummary(kind: string, body: Record<string, unknown>): Record<string, unknown> {
  const attrs = (body.object_attributes ?? {}) as Record<string, unknown>;
  const pick = (value: unknown) => (typeof value === "string" || typeof value === "number" ? value : null);
  switch (kind) {
    case "push":
    case "tag_push":
      return { ref: pick(body.ref), after: pick(body.after), commits: Array.isArray(body.commits) ? body.commits.length : 0 };
    case "merge_request":
      return { iid: pick(attrs.iid), action: pick(attrs.action), state: pick(attrs.state), url: pick(attrs.url) };
    case "issue":
      return { iid: pick(attrs.iid), action: pick(attrs.action), state: pick(attrs.state), url: pick(attrs.url) };
    case "pipeline":
      return { id: pick(attrs.id), status: pick(attrs.status), ref: pick(attrs.ref) };
    default:
      return {};
  }
}

/**
 * Agents never work on the default branch of a GitLab project (decision of 2026-12-02): every
 * task gets its own worktree on a new branch from the latest default branch, and every run on
 * that task reuses it. Pushes go to that branch; merging stays a human step (merge request).
 */
export const GITLAB_TASK_BRANCH_POLICY = {
  enabled: true,
  defaultMode: "isolated_workspace",
  allowIssueOverride: false,
  workspaceStrategy: { type: "git_worktree", branchTemplate: "paperclip/{{issue.identifier}}-{{slug}}" },
} as const;

export function gitlabRoutes(db: Db, options: GitlabRouteOptions = {}) {
  const router = Router();
  const fetchImpl = options.fetchImpl;

  async function companyFromParams(req: Request): Promise<string> {
    const companyId = String(req.params.companyId);
    if (!UUID_RE.test(companyId)) throw notFound("Company not found");
    return companyId;
  }

  async function instanceFor(companyId: string, instanceId: string) {
    if (!UUID_RE.test(instanceId)) throw notFound("GitLab instance not found");
    const instance = await loadGitlabInstance(db, companyId, instanceId);
    if (!instance) throw notFound("GitLab instance not found");
    return instance;
  }

  // ── Instances ─────────────────────────────────────────────────────────────

  router.get("/companies/:companyId/gitlab/instances", async (req, res) => {
    const companyId = await companyFromParams(req);
    assertCompanyAccess(req, companyId);
    const rows = await db.select({ id: gitlabInstances.id, baseUrl: gitlabInstances.baseUrl, label: gitlabInstances.label, status: gitlabInstances.status,
      accessSyncedAt: gitlabInstances.accessSyncedAt, accessSyncError: gitlabInstances.accessSyncError })
      .from(gitlabInstances).where(eq(gitlabInstances.companyId, companyId));
    res.json({ instances: rows });
  });

  router.post("/companies/:companyId/gitlab/instances", validate(createInstanceSchema), async (req, res) => {
    const companyId = await companyFromParams(req);
    await assertCan(db, req, "integrations:manage", { type: "company", companyId }, { notFoundMessage: "Company not found" });
    const userId = boardUserId(req);
    let baseUrl: string;
    try {
      baseUrl = normalizeGitlabBaseUrl(req.body.baseUrl);
    } catch (error) {
      throw unprocessable(error instanceof Error ? error.message : "Invalid GitLab URL");
    }
    const existing = await db.select({ id: gitlabInstances.id }).from(gitlabInstances)
      .where(and(eq(gitlabInstances.companyId, companyId), eq(gitlabInstances.baseUrl, baseUrl)));
    if (existing.length > 0) throw conflict("This GitLab instance is already connected");
    const [instance] = await db.insert(gitlabInstances).values({
      companyId, baseUrl, label: req.body.label ?? new URL(baseUrl).host, createdByUserId: userId,
    }).returning();
    const saved = await saveUserGitlabCredential(db, {
      companyId, instanceId: instance!.id, userId, token: req.body.token, fetchImpl,
      audit: { actorType: "user", actorUserId: userId },
    });
    if (!saved.ok) {
      await db.delete(gitlabInstances).where(eq(gitlabInstances.id, instance!.id));
      res.status(422).json({ error: saved.validation.message, code: `gitlab_${saved.validation.code}` });
      return;
    }
    await recordRequestAuditEvent(db, req, {
      companyId, action: "integration.connected", resourceType: "gitlab_instance", resourceId: instance!.id,
      details: { provider: "gitlab", baseUrl },
    });
    res.status(201).json({ instance, credential: saved.credential });
  });

  router.delete("/companies/:companyId/gitlab/instances/:instanceId", async (req, res) => {
    const companyId = await companyFromParams(req);
    await assertCan(db, req, "integrations:manage", { type: "company", companyId }, { notFoundMessage: "Company not found" });
    const instance = await instanceFor(companyId, String(req.params.instanceId));
    await db.delete(gitlabInstances).where(eq(gitlabInstances.id, instance.id));
    await recordRequestAuditEvent(db, req, {
      companyId, action: "integration.disconnected", resourceType: "gitlab_instance", resourceId: instance.id,
      details: { provider: "gitlab", baseUrl: instance.baseUrl },
    });
    res.json({ ok: true });
  });

  // ── The signed-in person's own GitLab access ──────────────────────────────

  router.get("/companies/:companyId/gitlab/me", async (req, res) => {
    const companyId = await companyFromParams(req);
    assertCompanyAccess(req, companyId);
    const userId = boardUserId(req);
    const instances = await db.select().from(gitlabInstances)
      .where(and(eq(gitlabInstances.companyId, companyId), eq(gitlabInstances.status, "active")));
    const result = [];
    for (const instance of instances) {
      const credential = await getUserGitlabCredential(db, { companyId, instanceId: instance.id, userId });
      const requiredFor = await gitlabProjectIdsForUser(db, { companyId, instanceId: instance.id, userId });
      result.push({
        instance: { id: instance.id, baseUrl: instance.baseUrl, label: instance.label },
        credential: credential ? toCredentialStatus(credential) : null,
        // A person assigned to GitLab-linked projects must connect before their agents can work there.
        required: requiredFor.length > 0,
        needsReconnect: Boolean(credential && credential.status !== "active"),
      });
    }
    res.set("Cache-Control", "no-store");
    res.json({ instances: result });
  });

  router.put("/companies/:companyId/gitlab/instances/:instanceId/credential", validate(saveCredentialSchema), async (req, res) => {
    const companyId = await companyFromParams(req);
    assertCompanyAccess(req, companyId);
    const userId = boardUserId(req);
    const instance = await instanceFor(companyId, String(req.params.instanceId));
    const saved = await saveUserGitlabCredential(db, {
      companyId, instanceId: instance.id, userId, token: req.body.token, fetchImpl,
      audit: { actorType: "user", actorUserId: userId, ip: req.ip ?? null },
    });
    if (!saved.ok) {
      res.status(422).json({
        error: saved.validation.message,
        code: `gitlab_${saved.validation.code}`,
        gitlabProjectIds: saved.validation.gitlabProjectIds ?? [],
      });
      return;
    }
    // The new token decides which GitLab-linked projects this person gets.
    const sync = await syncGitlabAccessForUser(db, { companyId, instanceId: instance.id, userId, fetchImpl })
      .catch((error) => { logger.warn({ err: error }, "GitLab access sync after token save failed"); return null; });
    res.status(saved.created ? 201 : 200).json({ credential: saved.credential, access: sync ? { added: sync.added.length, removed: sync.removed.length, status: sync.status } : null });
  });

  router.post("/companies/:companyId/gitlab/instances/:instanceId/credential/validate", async (req, res) => {
    const companyId = await companyFromParams(req);
    assertCompanyAccess(req, companyId);
    const userId = boardUserId(req);
    const instance = await instanceFor(companyId, String(req.params.instanceId));
    const status = await revalidateUserGitlabCredential(db, { companyId, instanceId: instance.id, userId, fetchImpl });
    if (!status) throw notFound("No GitLab credential saved");
    res.json({ credential: status });
  });

  router.delete("/companies/:companyId/gitlab/instances/:instanceId/credential", async (req, res) => {
    const companyId = await companyFromParams(req);
    assertCompanyAccess(req, companyId);
    const userId = boardUserId(req);
    const instance = await instanceFor(companyId, String(req.params.instanceId));
    const removed = await deleteUserGitlabCredential(db, {
      companyId, instanceId: instance.id, userId, audit: { actorType: "user", actorUserId: userId, ip: req.ip ?? null },
    });
    if (!removed) throw notFound("No GitLab credential saved");
    res.json({ ok: true });
  });

  /** Lists GitLab projects the person's own token can reach, to pick one to link. */
  router.get("/companies/:companyId/gitlab/instances/:instanceId/projects", async (req, res) => {
    const companyId = await companyFromParams(req);
    assertCompanyAccess(req, companyId);
    const userId = boardUserId(req);
    const instance = await instanceFor(companyId, String(req.params.instanceId));
    const resolved = await resolveGitlabTokenForUser(db, { companyId, instanceId: instance.id, userId });
    if (!resolved) throw unprocessable("Connect your GitLab account first");
    const search = typeof req.query.search === "string" ? req.query.search.slice(0, 100) : "";
    try {
      const result = await gitlabApiClient({ baseUrl: instance.baseUrl, token: resolved.token, fetchImpl }).searchProjects(search);
      if (result.status !== 200 || !Array.isArray(result.data)) throw new GitlabApiError(result.status, "GitLab refused the project list");
      res.json({ projects: result.data.map((project) => ({
        id: project.id, pathWithNamespace: project.path_with_namespace, webUrl: project.web_url, defaultBranch: project.default_branch ?? null,
      })) });
    } catch (error) {
      res.status(502).json({ error: error instanceof Error ? error.message : "GitLab request failed" });
    }
  });

  // ── Project links ─────────────────────────────────────────────────────────

  async function readableProject(req: Request, res: Parameters<typeof getAccessibleResource>[1]) {
    const id = String(req.params.id);
    if (!UUID_RE.test(id)) {
      res.status(404).json({ error: "Project not found" });
      return null;
    }
    const project = await getAccessibleResource(req, res,
      db.select().from(projects).where(eq(projects.id, id)).then((rows) => rows[0] ?? null), "Project not found");
    if (!project) return null;
    const decision = await authorizationService(db).can(req.actor, "project:read", { type: "project", companyId: project.companyId, projectId: project.id });
    if (!decision.allowed) {
      res.status(404).json({ error: "Project not found" });
      return null;
    }
    return project;
  }

  /** Company integrations:manage, or project:gitlab_link_repo on this project. */
  async function assertMayLinkRepos(req: Request, project: { id: string; companyId: string }) {
    const userId = boardUserId(req);
    const manage = await authorizationService(db).can(req.actor, "integrations:manage", { type: "company", companyId: project.companyId });
    if (manage.allowed) return userId;
    if (await userHasProjectPermission(db, { companyId: project.companyId, projectId: project.id, userId }, "project:gitlab_link_repo")) {
      const role = req.actor.memberships?.find((membership) => membership.companyId === project.companyId)?.membershipRole;
      if (role === "manager" || role === "project_member") return userId;
    }
    throw forbidden("Linking GitLab projects needs integration management or the project admin role");
  }

  router.get("/projects/:id/gitlab-links", async (req, res) => {
    const project = await readableProject(req, res);
    if (!project) return;
    const rows = await db.select({
      id: gitlabProjectLinks.id, gitlabInstanceId: gitlabProjectLinks.gitlabInstanceId, gitlabProjectId: gitlabProjectLinks.gitlabProjectId,
      pathWithNamespace: gitlabProjectLinks.pathWithNamespace, webUrl: gitlabProjectLinks.webUrl, defaultBranch: gitlabProjectLinks.defaultBranch,
      hasWebhook: gitlabProjectLinks.gitlabWebhookId,
    }).from(gitlabProjectLinks).where(and(eq(gitlabProjectLinks.companyId, project.companyId), eq(gitlabProjectLinks.projectId, project.id)));
    res.json({ links: rows.map((row) => ({ ...row, hasWebhook: row.hasWebhook !== null })) });
  });

  router.post("/projects/:id/gitlab-links", validate(createLinkSchema), async (req, res) => {
    const project = await readableProject(req, res);
    if (!project) return;
    const userId = await assertMayLinkRepos(req, project);
    const instance = await instanceFor(project.companyId, req.body.gitlabInstanceId);
    const resolved = await resolveGitlabTokenForUser(db, { companyId: project.companyId, instanceId: instance.id, userId });
    if (!resolved) throw unprocessable("Connect your GitLab account first");
    const client = gitlabApiClient({ baseUrl: instance.baseUrl, token: resolved.token, fetchImpl });
    const gitlabProjectId = req.body.gitlabProjectId as number;
    const [details, member] = await Promise.all([
      client.project(gitlabProjectId),
      client.effectiveMember(gitlabProjectId, resolved.credential.gitlabUserId ?? 0),
    ]);
    if (details.status !== 200 || !details.data || member.status !== 200 || (member.data?.access_level ?? 0) < GITLAB_REQUIRED_ACCESS_LEVEL) {
      throw unprocessable("Your GitLab account needs Developer access or more on that project");
    }
    const { link, webhook } = await linkGitlabProject({
      project, instanceId: instance.id, client, gitlabProjectId, details: details.data, userId, createWebhook: req.body.createWebhook !== false,
    });
    await recordRequestAuditEvent(db, req, {
      companyId: project.companyId, action: "integration.updated", resourceType: "project", resourceId: project.id,
      details: { provider: "gitlab", linked: link.pathWithNamespace, webhook: webhook.created },
    });
    // People whose GitLab access covers the new repository get the project now.
    await syncGitlabAccessForInstance(db, { companyId: project.companyId, instanceId: instance.id, fetchImpl })
      .catch((error) => logger.warn({ err: error }, "GitLab access sync after linking failed"));
    res.status(201).json({ link: { ...link, webhookSecretCiphertext: undefined }, webhook });
  });

  // ── Import projects and access sync (docs/integrations/gitlab.md, "Access from GitLab") ──

  async function assertMayImport(req: Request, companyId: string) {
    await assertCan(db, req, "integrations:manage", { type: "company", companyId }, { notFoundMessage: "Company not found" });
    await assertCan(db, req, "projects:create", { type: "company", companyId }, { notFoundMessage: "Company not found" });
    return boardUserId(req);
  }

  /** The importer's GitLab projects, marking those already linked in this company. */
  router.get("/companies/:companyId/gitlab/instances/:instanceId/importable-projects", async (req, res) => {
    const companyId = await companyFromParams(req);
    const userId = await assertMayImport(req, companyId);
    const instance = await instanceFor(companyId, String(req.params.instanceId));
    const resolved = await resolveGitlabTokenForUser(db, { companyId, instanceId: instance.id, userId });
    if (!resolved) throw unprocessable("Connect your GitLab account first");
    const client = gitlabApiClient({ baseUrl: instance.baseUrl, token: resolved.token, fetchImpl });
    const found: Array<{ id: number; name: string; pathWithNamespace: string; webUrl: string }> = [];
    for (let page = 1; page <= 20; page += 1) {
      const result = await client.memberProjectsPage(page);
      if (result.status !== 200 || !Array.isArray(result.data)) throw new GitlabApiError(result.status === 401 ? 401 : 502, "GitLab refused the project list");
      for (const project of result.data) {
        found.push({ id: project.id, name: project.name ?? project.path_with_namespace, pathWithNamespace: project.path_with_namespace, webUrl: project.web_url });
      }
      if (result.data.length < 100) break;
    }
    const links = await db.select({ gitlabProjectId: gitlabProjectLinks.gitlabProjectId, projectId: gitlabProjectLinks.projectId, projectName: projects.name })
      .from(gitlabProjectLinks).innerJoin(projects, eq(projects.id, gitlabProjectLinks.projectId))
      .where(and(eq(gitlabProjectLinks.companyId, companyId), eq(gitlabProjectLinks.gitlabInstanceId, instance.id)));
    const linked = new Map(links.map((link) => [link.gitlabProjectId, link]));
    res.json({ projects: found.map((project) => ({
      ...project,
      linkedProjectId: linked.get(project.id)?.projectId ?? null,
      linkedProjectName: linked.get(project.id)?.projectName ?? null,
    })) });
  });

  /** Create one Paperclip project per chosen GitLab project, linked, then sync everyone's access. */
  router.post("/companies/:companyId/gitlab/instances/:instanceId/import", validate(z.object({
    gitlabProjectIds: z.array(z.number().int().positive()).min(1).max(100),
  }).strict()), async (req, res) => {
    const companyId = await companyFromParams(req);
    const userId = await assertMayImport(req, companyId);
    const instance = await instanceFor(companyId, String(req.params.instanceId));
    const resolved = await resolveGitlabTokenForUser(db, { companyId, instanceId: instance.id, userId });
    if (!resolved) throw unprocessable("Connect your GitLab account first");
    const client = gitlabApiClient({ baseUrl: instance.baseUrl, token: resolved.token, fetchImpl });
    const already = new Set((await db.select({ gitlabProjectId: gitlabProjectLinks.gitlabProjectId }).from(gitlabProjectLinks)
      .where(and(eq(gitlabProjectLinks.companyId, companyId), eq(gitlabProjectLinks.gitlabInstanceId, instance.id)))).map((row) => row.gitlabProjectId));
    const imported: Array<{ gitlabProjectId: number; projectId: string; name: string; webhook: boolean }> = [];
    const skipped: Array<{ gitlabProjectId: number; reason: string }> = [];
    for (const gitlabProjectId of [...new Set(req.body.gitlabProjectIds as number[])]) {
      if (already.has(gitlabProjectId)) { skipped.push({ gitlabProjectId, reason: "already_linked" }); continue; }
      const details = await client.project(gitlabProjectId);
      if (details.status !== 200 || !details.data) { skipped.push({ gitlabProjectId, reason: "not_accessible" }); continue; }
      const name = ((details.data as { name?: string }).name ?? details.data.path_with_namespace).slice(0, 200);
      const project = await db.transaction(async (tx) => {
        const service = projectService(tx as unknown as Db);
        const created = await service.create(companyId, {
          name, description: `Imported from GitLab ${details.data!.path_with_namespace}`, privacyOwnerUserId: userId,
          executionWorkspacePolicy: GITLAB_TASK_BRANCH_POLICY,
        } as never, { userId });
        if (details.data!.http_url_to_repo) {
          await service.createWorkspace(created.id, { name: details.data!.path_with_namespace, repoUrl: details.data!.http_url_to_repo } as never);
        }
        return created;
      });
      const { webhook } = await linkGitlabProject({ project: { id: project.id, companyId }, instanceId: instance.id, client, gitlabProjectId, details: details.data, userId, createWebhook: true });
      await logActivity(db, { companyId, actorType: "user", actorId: userId, action: "project.created", entityType: "project", entityId: project.id,
        details: { name, source: "gitlab_import", gitlabProjectId, pathWithNamespace: details.data.path_with_namespace } });
      imported.push({ gitlabProjectId, projectId: project.id, name, webhook: webhook.created });
    }
    await recordRequestAuditEvent(db, req, {
      companyId, action: "integration.updated", resourceType: "gitlab_instance", resourceId: instance.id,
      details: { provider: "gitlab", imported: imported.map((row) => row.gitlabProjectId), skipped },
    });
    const sync = await syncGitlabAccessForInstance(db, { companyId, instanceId: instance.id, fetchImpl });
    res.status(201).json({ imported, skipped, access: { people: sync.users.length, error: sync.error } });
  });

  /** "Sync now": re-check everyone's GitLab access for this instance. */
  router.post("/companies/:companyId/gitlab/instances/:instanceId/access-sync", async (req, res) => {
    const companyId = await companyFromParams(req);
    await assertCan(db, req, "integrations:manage", { type: "company", companyId }, { notFoundMessage: "Company not found" });
    const instance = await instanceFor(companyId, String(req.params.instanceId));
    const result = await syncGitlabAccessForInstance(db, { companyId, instanceId: instance.id, fetchImpl });
    await recordRequestAuditEvent(db, req, {
      companyId, action: "integration.updated", resourceType: "gitlab_instance", resourceId: instance.id,
      details: { provider: "gitlab", accessSync: true, people: result.users.length, error: result.error },
    });
    res.json({
      error: result.error,
      people: result.users.map((user) => ({ userId: user.userId, status: user.status, added: user.added.length, updated: user.updated.length, removed: user.removed.length })),
    });
  });

  /** Link one GitLab project to one Paperclip project, with a webhook when possible. */
  async function linkGitlabProject(input: {
    project: { id: string; companyId: string };
    instanceId: string;
    client: ReturnType<typeof gitlabApiClient>;
    gitlabProjectId: number;
    details: { path_with_namespace: string; web_url: string; http_url_to_repo?: string; default_branch?: string | null };
    userId: string;
    createWebhook: boolean;
  }) {
    const { project, client, gitlabProjectId, details, userId } = input;
    const [link] = await db.insert(gitlabProjectLinks).values({
      companyId: project.companyId, projectId: project.id, gitlabInstanceId: input.instanceId, gitlabProjectId,
      pathWithNamespace: details.path_with_namespace, webUrl: details.web_url,
      httpUrlToRepo: details.http_url_to_repo ?? null, defaultBranch: details.default_branch ?? null, linkedByUserId: userId,
    }).onConflictDoNothing().returning();
    if (!link) throw conflict("That GitLab project is already linked to this project");

    let webhook: { created: boolean; error?: string } = { created: false };
    if (input.createWebhook && options.publicBaseUrl) {
      const secrets = generateGitlabWebhookSecrets();
      const hookUrl = `${options.publicBaseUrl.replace(/\/+$/, "")}/api/gitlab/webhooks/${link.id}`;
      const events = { push_events: true, merge_requests_events: true, issues_events: true, pipeline_events: true, enable_ssl_verification: true };
      let hook = await client.createHook(gitlabProjectId, { url: hookUrl, token: secrets.secretToken, signing_token: secrets.signingKey, ...events });
      let stored: WebhookSecretsPlain = { signingKey: secrets.signingKey, secretToken: secrets.secretToken };
      if (hook.status === 400 || hook.status === 422) {
        // GitLab before 19.1 has no signing tokens: fall back to the secret token alone.
        hook = await client.createHook(gitlabProjectId, { url: hookUrl, token: secrets.secretToken, ...events });
        stored = { signingKey: null, secretToken: secrets.secretToken };
      }
      if ((hook.status === 201 || hook.status === 200) && hook.data?.id) {
        await db.update(gitlabProjectLinks).set({
          gitlabWebhookId: hook.data.id,
          webhookSecretCiphertext: encryptCredential(JSON.stringify(stored), webhookSecretAad(project.companyId, link.id)) as unknown as Record<string, unknown>,
          updatedAt: new Date(),
        }).where(eq(gitlabProjectLinks.id, link.id));
        webhook = { created: true };
      } else {
        webhook = { created: false, error: hook.status === 403 ? "Creating webhooks needs Maintainer access on the GitLab project" : `GitLab answered ${hook.status}` };
      }
    }
    await logActivity(db, {
      companyId: project.companyId, actorType: "user", actorId: userId, action: "project.gitlab_linked",
      entityType: "project", entityId: project.id, details: { gitlabProjectId, pathWithNamespace: link.pathWithNamespace, webhook: webhook.created },
    });
    return { link, webhook };
  }

  router.delete("/projects/:id/gitlab-links/:linkId", async (req, res) => {
    const project = await readableProject(req, res);
    if (!project) return;
    const userId = await assertMayLinkRepos(req, project);
    const linkId = String(req.params.linkId);
    if (!UUID_RE.test(linkId)) throw notFound("GitLab link not found");
    const [link] = await db.select().from(gitlabProjectLinks)
      .where(and(eq(gitlabProjectLinks.id, linkId), eq(gitlabProjectLinks.projectId, project.id), eq(gitlabProjectLinks.companyId, project.companyId)));
    if (!link) throw notFound("GitLab link not found");
    if (link.gitlabWebhookId) {
      const instance = await loadGitlabInstance(db, project.companyId, link.gitlabInstanceId);
      const resolved = instance ? await resolveGitlabTokenForUser(db, { companyId: project.companyId, instanceId: instance.id, userId }) : null;
      if (instance && resolved) {
        await gitlabApiClient({ baseUrl: instance.baseUrl, token: resolved.token, fetchImpl })
          .deleteHook(link.gitlabProjectId, link.gitlabWebhookId).catch(() => null);
      }
    }
    await db.delete(gitlabProjectLinks).where(eq(gitlabProjectLinks.id, link.id));
    await recordRequestAuditEvent(db, req, {
      companyId: project.companyId, action: "integration.updated", resourceType: "project", resourceId: project.id,
      details: { provider: "gitlab", unlinked: link.pathWithNamespace },
    });
    res.json({ ok: true });
  });

  // ── Inbound webhooks (no session; verified per link) ──────────────────────

  router.post("/gitlab/webhooks/:linkId", async (req, res) => {
    const linkId = String(req.params.linkId);
    const reject = async (reason: string, companyId: string | null) => {
      if (companyId) {
        await recordAuditEvent(db, {
          companyId, actorType: "anonymous", action: "integration.webhook_rejected", outcome: "denied",
          resourceType: "gitlab_link", resourceId: linkId, ip: req.ip ?? null, details: { provider: "gitlab", reason },
        });
      }
      // One answer for unknown links and bad signatures: nothing to enumerate.
      res.status(401).json({ error: "Webhook verification failed" });
    };
    if (!UUID_RE.test(linkId)) return reject("unknown_link", null);
    const [link] = await db.select().from(gitlabProjectLinks).where(eq(gitlabProjectLinks.id, linkId));
    if (!link || !link.webhookSecretCiphertext) return reject("unknown_link", link?.companyId ?? null);
    let secrets: WebhookSecretsPlain;
    try {
      secrets = JSON.parse(decryptCredential(link.webhookSecretCiphertext, webhookSecretAad(link.companyId, link.id))) as WebhookSecretsPlain;
    } catch {
      logger.warn({ linkId }, "gitlab webhook secrets could not be decrypted");
      return reject("secret_unreadable", link.companyId);
    }
    const rawBody = (req as unknown as { rawBody?: Buffer }).rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}));
    const verdict = verifyGitlabWebhook({ headers: req.headers, rawBody, secrets });
    if (!verdict.ok) return reject(verdict.reason, link.companyId);

    const kind = gitlabEventKind(verdict.eventName);
    const summary = webhookSummary(kind, (req.body ?? {}) as Record<string, unknown>);
    const inserted = await db.insert(gitlabWebhookDeliveries).values({
      companyId: link.companyId, linkId: link.id, deliveryId: verdict.deliveryId.slice(0, 200),
      eventName: verdict.eventName.slice(0, 80), verifiedBy: verdict.verifiedBy, summary,
    }).onConflictDoNothing().returning({ id: gitlabWebhookDeliveries.id });
    if (inserted.length === 0) {
      res.status(200).json({ ok: true, duplicate: true });
      return;
    }
    await logActivity(db, {
      companyId: link.companyId, actorType: "system", actorId: "gitlab", action: `gitlab.${kind}`,
      entityType: "project", entityId: link.projectId, details: { pathWithNamespace: link.pathWithNamespace, ...summary },
    });
    res.status(202).json({ ok: true });
  });

  return router;
}

/** Exported for tests: the AAD under which a link's webhook secrets are sealed. */
export const gitlabWebhookSecretAad = webhookSecretAad;
