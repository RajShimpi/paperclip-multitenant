import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, gitlabInstances, heartbeatRuns, runIdentityContexts } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import type { GitAuthInvocation } from "../git-credentials.js";
import { createRunSecretRedactionRegistry } from "../run-secret-redaction.js";
import { resolveGitlabTokenForUser } from "./gitlab-credentials.js";

/**
 * Git authentication for remotes on a company's GitLab instances.
 *
 * - The token belongs to the run's acting person: the task's responsible person, else the
 *   agent's `acting_user_id`. Nothing else is consulted. Without a usable credential the
 *   invocation carries no token and clears every ambient credential helper, so git fails
 *   with an authentication error instead of borrowing anyone else's access.
 * - The credential helper is URL-scoped to the instance, and the helper itself re-checks
 *   the requested host (same two gates as the GitHub helper). The token travels in an
 *   environment variable, never in argv or the remote URL. GitLab accepts any non-empty
 *   username with a token as the password.
 * - When a run id is known, the token is registered in that run's redaction registry,
 *   so transcripts and logs show a placeholder instead of the token.
 */

export const GITLAB_GIT_TOKEN_ENV_KEY = "PAPERCLIP_GITLAB_TOKEN";

function helperFor(host: string): string {
  const escaped = host.replace(/[^A-Za-z0-9.:\[\]-]/g, "");
  return `!f() { ok=; proto=; while IFS= read -r l && [ -n "$l" ]; do case "$l" in host=${escaped}) ok=1;; protocol=https|protocol=http) proto=1;; esac; done; if [ "$1" = get ] && [ -n "$ok" ] && [ -n "$proto" ] && [ -n "$${GITLAB_GIT_TOKEN_ENV_KEY}" ]; then printf 'username=paperclip\\npassword=%s\\n' "$${GITLAB_GIT_TOKEN_ENV_KEY}"; fi; }; f`;
}

/** The instance whose base URL owns this remote, matched by origin and path prefix. */
export function matchGitlabInstance<T extends { baseUrl: string }>(remoteUrl: string, instances: readonly T[]): T | null {
  let normalized = remoteUrl.trim();
  const scp = /^git@([^:/]+):(.+)$/.exec(normalized);
  if (scp) normalized = `https://${scp[1]}/${scp[2]}`;
  let url: URL;
  try {
    url = new URL(normalized);
  } catch {
    return null;
  }
  if (url.username && url.protocol !== "ssh:") return null; // an operator's inline credential is left alone
  for (const instance of instances) {
    let base: URL;
    try {
      base = new URL(instance.baseUrl);
    } catch {
      continue;
    }
    if (url.hostname.toLowerCase() !== base.hostname.toLowerCase()) continue;
    const basePath = base.pathname.replace(/\/+$/, "");
    if (basePath && !url.pathname.startsWith(`${basePath}/`)) continue;
    return instance;
  }
  return null;
}

export function buildGitlabAuthInvocation(baseUrl: string, token: string | null): GitAuthInvocation {
  const base = new URL(baseUrl);
  const prefix = `${base.origin}${base.pathname.replace(/\/+$/, "")}`;
  const helper = helperFor(base.host);
  const configEntries: Array<[string, string]> = [
    ["credential.helper", ""],
    [`credential.${prefix}.helper`, helper],
    [`url.${base.origin}/.insteadOf`, `git@${base.hostname}:`],
  ];
  return {
    configArgs: ["-c", "credential.helper=", "-c", `credential.${prefix}.helper=${helper}`],
    env: {
      [GITLAB_GIT_TOKEN_ENV_KEY]: token ?? "",
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: String(configEntries.length),
      ...Object.fromEntries(configEntries.flatMap(([key, value], index) => [
        [`GIT_CONFIG_KEY_${index}`, key],
        [`GIT_CONFIG_VALUE_${index}`, value],
      ])),
    },
    source: "company_secret",
    secretName: null,
  };
}

export type GitlabRemoteAuthResult = { matched: false } | { matched: true; invocation: GitAuthInvocation; actingUserId: string | null; hasToken: boolean };

export async function resolveGitlabRemoteAuth(
  db: Db,
  companyId: string,
  remoteUrl: string,
  context: { responsibleUserId?: string | null; agentId?: string | null; heartbeatRunId?: string | null } = {},
): Promise<GitlabRemoteAuthResult> {
  const instances = await db.select({ id: gitlabInstances.id, baseUrl: gitlabInstances.baseUrl })
    .from(gitlabInstances)
    .where(and(eq(gitlabInstances.companyId, companyId), eq(gitlabInstances.status, "active")));
  const instance = matchGitlabInstance(remoteUrl, instances);
  if (!instance) return { matched: false };

  let actingUserId = context.responsibleUserId ?? null;
  if (actingUserId && context.heartbeatRunId) {
    // A run whose identity fell back to the company default acts for nobody in
    // particular: it must not receive that default person's GitLab access.
    const [identity] = await db.select({ cause: runIdentityContexts.cause })
      .from(heartbeatRuns)
      .innerJoin(runIdentityContexts, eq(runIdentityContexts.id, heartbeatRuns.activeIdentityContextId))
      .where(and(eq(heartbeatRuns.id, context.heartbeatRunId), eq(heartbeatRuns.companyId, companyId)));
    if (identity?.cause === "company_default") actingUserId = null;
  }
  if (!actingUserId && context.agentId) {
    const [agent] = await db.select({ actingUserId: agents.actingUserId, createdByUserId: agents.createdByUserId }).from(agents)
      .where(and(eq(agents.id, context.agentId), eq(agents.companyId, companyId)));
    actingUserId = agent ? agent.actingUserId || agent.createdByUserId || null : null;
  }
  let resolved = actingUserId
    ? await resolveGitlabTokenForUser(db, { companyId, instanceId: instance.id, userId: actingUserId })
    : null;
  if (resolved && context.heartbeatRunId) {
    try {
      await createRunSecretRedactionRegistry(db).register(companyId, context.heartbeatRunId, resolved.token);
    } catch (error) {
      // Fail closed: a token that could not be registered for redaction is not handed out.
      logger.warn({ runId: context.heartbeatRunId, err: error instanceof Error ? error.message : String(error) }, "could not register GitLab token for redaction");
      resolved = null;
    }
  }
  return {
    matched: true,
    invocation: buildGitlabAuthInvocation(instance.baseUrl, resolved?.token ?? null),
    actingUserId,
    hasToken: Boolean(resolved),
  };
}
