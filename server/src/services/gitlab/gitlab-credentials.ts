import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  companyMemberships,
  gitlabInstances,
  gitlabProjectLinks,
  projectAccessMembers,
  userGitlabCredentials,
} from "@paperclipai/db";
import { isProjectScopedOrgRole } from "@paperclipai/shared";
import { credentialLast4, decryptCredential, encryptCredential } from "../../secrets/credential-envelope.js";
import { logger } from "../../middleware/logger.js";
import { recordAuditEvent, type AuditEventInput } from "../audit-logs.js";
import { notifyUser } from "../notifications.js";
import { validateGitlabToken, type FetchLike, type GitlabTokenValidation } from "./gitlab-api.js";

/**
 * Each person's GitLab access token (docs/MULTITENANT_PLAN.md §5).
 *
 * - Saving validates the token against GitLab first: it must be active, unexpired, have
 *   enough scope, and reach every GitLab project linked to a Paperclip project the person
 *   can use. A token that fails is not stored.
 * - The token is envelope-encrypted, bound to (company, instance, user). Reads return
 *   `tokenLast4`, never the token.
 * - `resolveGitlabTokenForUser` is the only way to get a plaintext token, and it takes the
 *   one user an agent is acting for. There is no lookup by "any credential in the company".
 */

type CredentialRow = typeof userGitlabCredentials.$inferSelect;

export type GitlabCredentialStatus = {
  id: string;
  gitlabInstanceId: string;
  tokenLast4: string;
  tokenKind: string;
  gitlabUsername: string | null;
  scopes: string[];
  expiresAt: string | null;
  status: string;
  lastValidatedAt: string | null;
  lastErrorCode: string | null;
};

export function gitlabCredentialAad(companyId: string, instanceId: string, userId: string): string {
  return `gitlab-credential:v1:${companyId}:${instanceId}:${userId}`;
}

export function toCredentialStatus(row: CredentialRow): GitlabCredentialStatus {
  return {
    id: row.id,
    gitlabInstanceId: row.gitlabInstanceId,
    tokenLast4: row.tokenLast4,
    tokenKind: row.tokenKind,
    gitlabUsername: row.gitlabUsername,
    scopes: row.scopes,
    expiresAt: row.expiresAt?.toISOString() ?? null,
    status: row.status,
    lastValidatedAt: row.lastValidatedAt?.toISOString() ?? null,
    lastErrorCode: row.lastErrorCode,
  };
}

/** GitLab project ids the user must be able to reach on this instance. */
export async function gitlabProjectIdsForUser(
  db: Pick<Db, "select">,
  input: { companyId: string; instanceId: string; userId: string },
): Promise<number[]> {
  const membership = await db
    .select({ role: companyMemberships.membershipRole })
    .from(companyMemberships)
    .where(and(
      eq(companyMemberships.companyId, input.companyId),
      eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.principalId, input.userId),
      eq(companyMemberships.status, "active"),
    ))
    .then((rows) => rows[0] ?? null);
  if (!membership) return [];
  const links = await db
    .select({ projectId: gitlabProjectLinks.projectId, gitlabProjectId: gitlabProjectLinks.gitlabProjectId })
    .from(gitlabProjectLinks)
    .where(and(eq(gitlabProjectLinks.companyId, input.companyId), eq(gitlabProjectLinks.gitlabInstanceId, input.instanceId)));
  if (!isProjectScopedOrgRole(membership.role)) return [...new Set(links.map((link) => link.gitlabProjectId))];
  if (links.length === 0) return [];
  const assigned = await db
    .select({ projectId: projectAccessMembers.projectId })
    .from(projectAccessMembers)
    .where(and(
      eq(projectAccessMembers.companyId, input.companyId),
      eq(projectAccessMembers.subjectType, "user"),
      eq(projectAccessMembers.subjectId, input.userId),
      inArray(projectAccessMembers.projectId, links.map((link) => link.projectId)),
    ));
  const assignedIds = new Set(assigned.map((row) => row.projectId));
  return [...new Set(links.filter((link) => assignedIds.has(link.projectId)).map((link) => link.gitlabProjectId))];
}

export async function loadGitlabInstance(db: Pick<Db, "select">, companyId: string, instanceId: string) {
  return db.select().from(gitlabInstances)
    .where(and(eq(gitlabInstances.id, instanceId), eq(gitlabInstances.companyId, companyId)))
    .then((rows) => rows[0] ?? null);
}

export type SaveGitlabCredentialResult =
  | { ok: true; credential: GitlabCredentialStatus; created: boolean }
  | { ok: false; validation: Extract<GitlabTokenValidation, { ok: false }> };

export async function saveUserGitlabCredential(
  db: Db,
  input: {
    companyId: string;
    instanceId: string;
    userId: string;
    token: string;
    fetchImpl?: FetchLike;
    audit?: Omit<AuditEventInput, "action" | "companyId">;
  },
): Promise<SaveGitlabCredentialResult> {
  const instance = await loadGitlabInstance(db, input.companyId, input.instanceId);
  if (!instance || instance.status !== "active") throw new Error("GitLab instance not found");
  const token = input.token.trim();
  // Project access comes from GitLab itself (gitlab-access-sync.ts): a valid token is never
  // refused for lacking a repository; it simply grants no access there. Run admission still
  // checks project access and a usable token, and GitLab refuses repositories the token cannot reach.
  const projectIds: number[] = [];
  const validation = await validateGitlabToken({ baseUrl: instance.baseUrl, token, gitlabProjectIds: projectIds, fetchImpl: input.fetchImpl });
  if (!validation.ok) {
    await recordAuditEvent(db, {
      ...(input.audit ?? { actorType: "user", actorUserId: input.userId }),
      companyId: input.companyId,
      action: "credential.invalid",
      outcome: "denied",
      resourceType: "gitlab_instance",
      resourceId: input.instanceId,
      details: { provider: "gitlab", code: validation.code, gitlabProjectIds: validation.gitlabProjectIds ?? [] },
    });
    return { ok: false, validation };
  }
  const now = new Date();
  const values = {
    companyId: input.companyId,
    gitlabInstanceId: input.instanceId,
    userId: input.userId,
    credentialCiphertext: encryptCredential(token, gitlabCredentialAad(input.companyId, input.instanceId, input.userId)) as unknown as Record<string, unknown>,
    tokenKind: validation.tokenKind,
    tokenLast4: credentialLast4(token),
    gitlabUserId: validation.gitlabUserId,
    gitlabUsername: validation.gitlabUsername,
    scopes: validation.scopes,
    expiresAt: validation.expiresAt,
    status: "active",
    lastValidatedAt: now,
    lastErrorCode: null,
    updatedAt: now,
  };
  const existing = await db.select({ id: userGitlabCredentials.id }).from(userGitlabCredentials)
    .where(and(eq(userGitlabCredentials.gitlabInstanceId, input.instanceId), eq(userGitlabCredentials.userId, input.userId)))
    .then((rows) => rows[0] ?? null);
  const [row] = existing
    ? await db.update(userGitlabCredentials).set(values).where(eq(userGitlabCredentials.id, existing.id)).returning()
    : await db.insert(userGitlabCredentials).values(values).returning();
  await recordAuditEvent(db, {
    ...(input.audit ?? { actorType: "user", actorUserId: input.userId }),
    companyId: input.companyId,
    action: "credential.added",
    resourceType: "gitlab_instance",
    resourceId: input.instanceId,
    details: { provider: "gitlab", tokenKind: validation.tokenKind, gitlabUsername: validation.gitlabUsername, replaced: Boolean(existing) },
  });
  return { ok: true, credential: toCredentialStatus(row!), created: !existing };
}

export async function getUserGitlabCredential(db: Pick<Db, "select">, input: { companyId: string; instanceId: string; userId: string }) {
  return db.select().from(userGitlabCredentials).where(and(
    eq(userGitlabCredentials.companyId, input.companyId),
    eq(userGitlabCredentials.gitlabInstanceId, input.instanceId),
    eq(userGitlabCredentials.userId, input.userId),
  )).then((rows) => rows[0] ?? null);
}

export async function deleteUserGitlabCredential(
  db: Db,
  input: { companyId: string; instanceId: string; userId: string; audit?: Omit<AuditEventInput, "action" | "companyId"> },
): Promise<boolean> {
  const removed = await db.delete(userGitlabCredentials).where(and(
    eq(userGitlabCredentials.companyId, input.companyId),
    eq(userGitlabCredentials.gitlabInstanceId, input.instanceId),
    eq(userGitlabCredentials.userId, input.userId),
  )).returning({ id: userGitlabCredentials.id });
  if (removed.length > 0) {
    await recordAuditEvent(db, {
      ...(input.audit ?? { actorType: "user", actorUserId: input.userId }),
      companyId: input.companyId,
      action: "credential.removed",
      resourceType: "gitlab_instance",
      resourceId: input.instanceId,
      details: { provider: "gitlab" },
    });
  }
  return removed.length > 0;
}

/** Usable now: active and not past its expiry. */
export function credentialUsable(row: Pick<CredentialRow, "status" | "expiresAt">, now: Date = new Date()): boolean {
  return row.status === "active" && (!row.expiresAt || row.expiresAt.getTime() > now.getTime());
}

/**
 * The plaintext token of exactly `userId` for this instance, or null. Never consults
 * any other person's credential: the caller passes the acting user, and a missing or
 * unusable credential means no token at all.
 */
export async function resolveGitlabTokenForUser(
  db: Pick<Db, "select">,
  input: { companyId: string; instanceId: string; userId: string },
): Promise<{ token: string; credential: CredentialRow } | null> {
  const row = await getUserGitlabCredential(db, input);
  if (!row || !credentialUsable(row)) return null;
  try {
    const token = decryptCredential(row.credentialCiphertext, gitlabCredentialAad(input.companyId, input.instanceId, input.userId));
    return { token, credential: row };
  } catch (error) {
    logger.warn({ credentialId: row.id, err: error instanceof Error ? error.name : "error" }, "gitlab credential could not be decrypted");
    return null;
  }
}

/**
 * Marks a credential unusable after GitLab refused it (expired, revoked, lost access).
 * Agents acting for this person then stop at their next run admission, and the person
 * sees a reconnect prompt from the credential status.
 */
export async function markGitlabCredentialUnusable(
  db: Db,
  input: { credentialId: string; companyId: string; userId: string; instanceId: string; status: "expired" | "revoked" | "invalid" | "insufficient"; code: string },
): Promise<void> {
  const updated = await db.update(userGitlabCredentials)
    .set({ status: input.status, lastErrorCode: input.code, lastValidatedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(userGitlabCredentials.id, input.credentialId), eq(userGitlabCredentials.status, "active")))
    .returning({ id: userGitlabCredentials.id });
  if (updated.length === 0) return;
  await recordAuditEvent(db, {
    companyId: input.companyId,
    actorType: "system",
    action: "credential.invalid",
    outcome: "failure",
    resourceType: "gitlab_instance",
    resourceId: input.instanceId,
    details: { provider: "gitlab", userId: input.userId, status: input.status, code: input.code },
  });
  await notifyUser(db, {
    companyId: input.companyId,
    userId: input.userId,
    kind: "gitlab_reconnect",
    title: "Reconnect your GitLab account",
    body: `GitLab reported your token as ${input.status}. Agents working for you cannot use GitLab until you save a new token.`,
    resourceType: "gitlab_instance",
    resourceId: input.instanceId,
    actionUrl: "/company/settings/security/gitlab",
    dedupeKey: `gitlab_reconnect:${input.instanceId}`,
  });
}

/** Re-validates a stored credential against GitLab and records the result. */
export async function revalidateUserGitlabCredential(
  db: Db,
  input: { companyId: string; instanceId: string; userId: string; fetchImpl?: FetchLike },
): Promise<GitlabCredentialStatus | null> {
  const instance = await loadGitlabInstance(db, input.companyId, input.instanceId);
  const resolved = await resolveGitlabTokenForUser(db, input);
  const row = resolved?.credential ?? await getUserGitlabCredential(db, input);
  if (!instance || !row) return null;
  if (!resolved) return toCredentialStatus(row);
  // As on save: repository access is the access sync's business, not the token's validity.
  const projectIds: number[] = [];
  const validation = await validateGitlabToken({ baseUrl: instance.baseUrl, token: resolved.token, gitlabProjectIds: projectIds, fetchImpl: input.fetchImpl });
  if (!validation.ok) {
    if (validation.code === "unreachable") return toCredentialStatus(row);
    const status = validation.code === "expired" ? "expired"
      : validation.code === "revoked" ? "revoked"
        : validation.code === "invalid" ? "invalid" : "insufficient";
    await markGitlabCredentialUnusable(db, { credentialId: row.id, companyId: input.companyId, userId: input.userId, instanceId: input.instanceId, status, code: validation.code });
  } else {
    await db.update(userGitlabCredentials).set({
      lastValidatedAt: new Date(), lastErrorCode: null, scopes: validation.scopes, expiresAt: validation.expiresAt, updatedAt: new Date(),
    }).where(eq(userGitlabCredentials.id, row.id));
  }
  const fresh = await getUserGitlabCredential(db, input);
  return fresh ? toCredentialStatus(fresh) : null;
}
