/**
 * Minimal GitLab REST v4 client for token validation, project lookup and webhook
 * setup. Endpoints and fields follow docs.gitlab.com as checked on 2026-12-01:
 *
 * - GET /user                                  → id, username, state, bot
 * - GET /personal_access_tokens/self           → scopes, expires_at, active, revoked
 *   (documented for personal access tokens; project/group tokens are handled by probing)
 * - GET /projects/:id/members/all/:user_id     → effective access_level, inherited included
 * - GET /projects/:id, GET /projects?membership=true
 * - POST /projects/:id/hooks                   → token, signing_token, *_events
 *
 * The token travels only in the PRIVATE-TOKEN header, only to the configured instance,
 * and redirects are refused, so a redirect cannot carry it to another host. Responses are
 * bounded by a timeout. Nothing here logs the token.
 */

export const GITLAB_ACCESS_LEVELS = { guest: 10, planner: 15, reporter: 20, developer: 30, maintainer: 40, owner: 50 } as const;
/** Agents push code, so a linked project needs Developer access or more. */
export const GITLAB_REQUIRED_ACCESS_LEVEL = GITLAB_ACCESS_LEVELS.developer;
const DEFAULT_TIMEOUT_MS = 10_000;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export class GitlabApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "GitlabApiError";
  }
}

/**
 * Normalizes an instance base URL: `https://gitlab.example.com` or a sub-path install
 * such as `https://example.com/gitlab`. Plain HTTP is allowed only for loopback hosts or
 * when PAPERCLIP_GITLAB_ALLOW_HTTP=true (tokens would otherwise cross the network in clear).
 */
export function normalizeGitlabBaseUrl(raw: string, env: NodeJS.ProcessEnv = process.env): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new GitlabApiError(422, "GitLab URL is not a valid URL");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new GitlabApiError(422, "GitLab URL must not contain credentials, a query or a fragment");
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(url.hostname);
  if (url.protocol === "http:" && !loopback && env.PAPERCLIP_GITLAB_ALLOW_HTTP?.trim().toLowerCase() !== "true") {
    throw new GitlabApiError(422, "GitLab URL must use https");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new GitlabApiError(422, "GitLab URL must use https");
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

export function gitlabApiClient(input: { baseUrl: string; token: string; fetchImpl?: FetchLike; timeoutMs?: number }) {
  const fetchImpl = input.fetchImpl ?? (globalThis.fetch as FetchLike);
  const timeoutMs = input.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  async function request<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<{ status: number; data: T | null }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(`${input.baseUrl}/api/v4${path}`, {
        method: init.method ?? "GET",
        headers: {
          "PRIVATE-TOKEN": input.token,
          Accept: "application/json",
          ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        redirect: "manual",
        signal: controller.signal,
      });
      if (response.status >= 300 && response.status < 400) {
        throw new GitlabApiError(502, "GitLab answered with a redirect; check the instance URL");
      }
      const text = await response.text();
      let data: T | null = null;
      if (text) {
        try {
          data = JSON.parse(text) as T;
        } catch {
          data = null;
        }
      }
      return { status: response.status, data };
    } catch (error) {
      if (error instanceof GitlabApiError) throw error;
      throw new GitlabApiError(503, controller.signal.aborted ? "GitLab did not answer in time" : "GitLab could not be reached");
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    request,
    currentUser: () => request<{ id: number; username: string; name?: string; state?: string; bot?: boolean }>("/user"),
    tokenSelf: () => request<{ id: number; name?: string; scopes?: string[]; expires_at?: string | null; active?: boolean; revoked?: boolean; user_id?: number }>("/personal_access_tokens/self"),
    effectiveMember: (projectId: number, userId: number) =>
      request<{ id: number; access_level: number; expires_at?: string | null }>(`/projects/${projectId}/members/all/${userId}`),
    project: (projectId: number) =>
      request<{ id: number; path_with_namespace: string; web_url: string; http_url_to_repo?: string; default_branch?: string | null }>(`/projects/${projectId}`),
    searchProjects: (search: string) =>
      request<Array<{ id: number; path_with_namespace: string; web_url: string; http_url_to_repo?: string; default_branch?: string | null }>>(
        `/projects?membership=true&simple=true&per_page=50&order_by=last_activity_at${search ? `&search=${encodeURIComponent(search)}` : ""}`,
      ),
    /** One page (100) of the projects the token's user is a member of, oldest first. */
    memberProjectsPage: (page: number) =>
      request<Array<{ id: number; name?: string; path_with_namespace: string; web_url: string; http_url_to_repo?: string; default_branch?: string | null; description?: string | null }>>(
        `/projects?membership=true&min_access_level=10&simple=true&per_page=100&order_by=id&sort=asc&page=${page}`,
      ),
    addMember: (projectId: number, userId: number, accessLevel: number) =>
      request<{ id: number; access_level: number }>(`/projects/${projectId}/members`, { method: "POST", body: { user_id: userId, access_level: accessLevel } }),
    editMember: (projectId: number, userId: number, accessLevel: number) =>
      request<{ id: number; access_level: number }>(`/projects/${projectId}/members/${userId}`, { method: "PUT", body: { access_level: accessLevel } }),
    /** Removes a direct membership only; access inherited from a group cannot be removed here. */
    removeMember: (projectId: number, userId: number) =>
      request<unknown>(`/projects/${projectId}/members/${userId}`, { method: "DELETE" }),
    createHook: (projectId: number, body: Record<string, unknown>) =>
      request<{ id: number }>(`/projects/${projectId}/hooks`, { method: "POST", body }),
    deleteHook: (projectId: number, hookId: number) =>
      request<unknown>(`/projects/${projectId}/hooks/${hookId}`, { method: "DELETE" }),
  };
}

export type GitlabTokenValidation =
  | {
      ok: true;
      gitlabUserId: number;
      gitlabUsername: string;
      tokenKind: "personal" | "project" | "group";
      scopes: string[];
      expiresAt: Date | null;
      projectAccess: Array<{ gitlabProjectId: number; accessLevel: number }>;
    }
  | {
      ok: false;
      code: "invalid" | "revoked" | "expired" | "insufficient_scope" | "no_project_access" | "unreachable";
      message: string;
      gitlabProjectIds?: number[];
    };

/** Scopes that allow both API reads (validation, lookups) and git push/pull over HTTPS. */
/**
 * Explains GitLab's 401/403 for the token check in words a person can act on, with GitLab's
 * own reason (its `message` / `error_description`). The token itself never appears.
 */
export function gitlabRefusalMessage(status: number, body: unknown): string {
  const record = body && typeof body === "object" ? body as Record<string, unknown> : {};
  const reason = [record.error_description, record.message, record.error]
    .find((value): value is string => typeof value === "string" && value.trim().length > 0)?.trim().slice(0, 200);
  if (status === 401) {
    return `GitLab says the token is not valid (401${reason ? `: ${reason}` : ""}). Check it was created on this GitLab server, is not expired or revoked, and was copied completely.`;
  }
  if (record.error === "insufficient_scope" || /scope/i.test(reason ?? "")) {
    return `GitLab says the token's scopes are not enough (403${reason ? `: ${reason}` : ""}). Create a personal access token with the api scope.`;
  }
  return `GitLab refused the token (403${reason ? `: ${reason}` : ""}). The GitLab account may be blocked, need to accept the terms of service, or be restricted by an administrator.`;
}

export function scopesAllowAgentWork(scopes: readonly string[]): boolean {
  if (scopes.includes("api")) return true;
  return scopes.includes("read_api") && scopes.includes("write_repository");
}

/**
 * Validates a token: it authenticates, is active and unexpired, has scopes enough for
 * API reads and git push, and its user has at least Developer access on every given
 * project. Personal tokens are checked through /personal_access_tokens/self. Project and
 * group tokens (bot users), whose self endpoint is not documented, are accepted on the
 * strength of the per-project access check, which their scopes must allow.
 */
export async function validateGitlabToken(input: {
  baseUrl: string;
  token: string;
  gitlabProjectIds: readonly number[];
  fetchImpl?: FetchLike;
  now?: Date;
}): Promise<GitlabTokenValidation> {
  const client = gitlabApiClient({ baseUrl: input.baseUrl, token: input.token, fetchImpl: input.fetchImpl });
  const now = input.now ?? new Date();
  try {
    const user = await client.currentUser();
    if (user.status === 401 || user.status === 403) return { ok: false, code: user.status === 403 ? "insufficient_scope" : "invalid", message: gitlabRefusalMessage(user.status, user.data) };
    if (user.status !== 200 || !user.data) return { ok: false, code: "unreachable", message: `GitLab answered ${user.status}` };
    if (user.data.state && user.data.state !== "active") {
      return { ok: false, code: "revoked", message: `The token's GitLab user is ${user.data.state}` };
    }
    const bot = user.data.bot === true;
    let scopes: string[] = [];
    let expiresAt: Date | null = null;
    const self = await client.tokenSelf();
    if (self.status === 200 && self.data) {
      if (self.data.revoked === true || self.data.active === false) return { ok: false, code: "revoked", message: "The token is revoked or inactive" };
      scopes = Array.isArray(self.data.scopes) ? self.data.scopes.filter((scope): scope is string => typeof scope === "string") : [];
      if (self.data.expires_at) {
        expiresAt = new Date(`${self.data.expires_at.slice(0, 10)}T23:59:59.999Z`);
        if (expiresAt.getTime() <= now.getTime()) return { ok: false, code: "expired", message: "The token has expired" };
      }
      if (!scopesAllowAgentWork(scopes)) {
        return { ok: false, code: "insufficient_scope", message: "The token needs the api scope, or read_api together with write_repository" };
      }
    } else if (!bot) {
      return { ok: false, code: "insufficient_scope", message: "GitLab did not describe this token; use a personal, project or group access token" };
    }
    const projectAccess: Array<{ gitlabProjectId: number; accessLevel: number }> = [];
    const missing: number[] = [];
    for (const gitlabProjectId of input.gitlabProjectIds) {
      const member = await client.effectiveMember(gitlabProjectId, user.data.id);
      const level = member.status === 200 ? member.data?.access_level ?? 0 : 0;
      if (member.status === 401 || member.status === 403) {
        if (bot && scopes.length === 0) return { ok: false, code: "insufficient_scope", message: "The token cannot read the GitLab API" };
      }
      if (level < GITLAB_REQUIRED_ACCESS_LEVEL) missing.push(gitlabProjectId);
      else projectAccess.push({ gitlabProjectId, accessLevel: level });
    }
    if (missing.length > 0) {
      return {
        ok: false,
        code: "no_project_access",
        message: "The token's user needs Developer access or more on every linked GitLab project",
        gitlabProjectIds: missing,
      };
    }
    return {
      ok: true,
      gitlabUserId: user.data.id,
      gitlabUsername: user.data.username,
      tokenKind: bot ? "project" : "personal",
      scopes,
      expiresAt,
      projectAccess,
    };
  } catch (error) {
    return { ok: false, code: "unreachable", message: error instanceof Error ? error.message : "GitLab could not be reached" };
  }
}
