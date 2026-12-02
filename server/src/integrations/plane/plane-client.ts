import { IntegrationProviderError } from "../types.js";

/**
 * Minimal Plane REST client (API v2: `/api/v2/…` with a trailing slash, `X-Api-Key`).
 * Source: developers.plane.so/api-reference/v2 (checked 2026-12-01).
 */

export interface PlaneWorkItem {
  id: string;
  name: string;
  description_html?: string | null;
  priority?: string | null;
  state_id?: string | null;
  identifier?: string | null;
  sequence_id?: number | null;
  project_id?: string | null;
  updated_at?: string | null;
  external_source?: string | null;
  external_id?: string | null;
}

export interface PlaneState {
  id: string;
  name: string;
  group: string;
}

export interface PlaneComment {
  id: string;
  comment_html?: string | null;
  updated_at?: string | null;
}

const REQUEST_TIMEOUT_MS = 15_000;

export function planeClient(input: { baseUrl: string; apiKey: string; fetchImpl: typeof fetch; signal?: AbortSignal }) {
  const base = input.baseUrl.replace(/\/+$/, "");

  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await input.fetchImpl(`${base}${path}`, {
        method,
        headers: {
          "X-Api-Key": input.apiKey,
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal,
      });
    } catch (error) {
      throw new IntegrationProviderError(`Plane could not be reached: ${error instanceof Error ? error.message : String(error)}`, true);
    }
    if (response.status === 429) {
      const retryAfter = Number(response.headers.get("retry-after"));
      throw new IntegrationProviderError("Plane rate limit reached", true, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 60_000, 429);
    }
    if (response.status === 401 || response.status === 403) {
      throw new IntegrationProviderError("Plane refused the API key", false, null, response.status);
    }
    if (response.status >= 500) throw new IntegrationProviderError(`Plane answered ${response.status}`, true, null, response.status);
    if (!response.ok) {
      const detail = await response.text().then((text) => text.slice(0, 300)).catch(() => "");
      throw new IntegrationProviderError(`Plane answered ${response.status}${detail ? `: ${detail}` : ""}`, false, null, response.status);
    }
    if (response.status === 204) return undefined as T;
    return await response.json() as T;
  }

  const projectPath = (slug: string, projectId: string) =>
    `/api/v2/workspaces/${encodeURIComponent(slug)}/projects/${encodeURIComponent(projectId)}`;

  return {
    me: () => request<{ id: string; email?: string; display_name?: string }>("GET", "/api/v2/users/me/"),
    project: (slug: string, projectId: string) =>
      request<{ id: string; name: string; identifier?: string }>("GET", `${projectPath(slug, projectId)}/`),
    states: async (slug: string, projectId: string) => {
      const result = await request<{ data?: PlaneState[]; results?: PlaneState[] } | PlaneState[]>(
        "GET", `${projectPath(slug, projectId)}/states/?per_page=200`);
      return Array.isArray(result) ? result : result.data ?? result.results ?? [];
    },
    workItem: (slug: string, projectId: string, id: string) =>
      request<PlaneWorkItem>("GET", `${projectPath(slug, projectId)}/work-items/${encodeURIComponent(id)}/`),
    createWorkItem: (slug: string, projectId: string, body: Record<string, unknown>) =>
      request<PlaneWorkItem>("POST", `${projectPath(slug, projectId)}/work-items/`, body),
    updateWorkItem: (slug: string, projectId: string, id: string, body: Record<string, unknown>) =>
      request<PlaneWorkItem>("PATCH", `${projectPath(slug, projectId)}/work-items/${encodeURIComponent(id)}/`, body),
    createComment: (slug: string, projectId: string, workItemId: string, body: Record<string, unknown>) =>
      request<PlaneComment>("POST", `${projectPath(slug, projectId)}/work-items/${encodeURIComponent(workItemId)}/comments/`, body),
  };
}
