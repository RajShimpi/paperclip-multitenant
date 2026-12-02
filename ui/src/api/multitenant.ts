import type { AuditLogEntry } from "@paperclipai/shared";
import { api } from "./client";

/** Client for the multi-tenant access, security and GitLab endpoints (docs/MULTITENANT_PLAN.md). */

export type CompanyCapabilities = {
  role: string;
  projectScoped: boolean;
  can: {
    manageMembers: boolean;
    invite: boolean;
    listUsers: boolean;
    createProjects: boolean;
    manageIntegrations: boolean;
    viewAudit: boolean;
    manageBudgets: boolean;
    viewAllCosts: boolean;
    orgSettings: boolean;
    /** May use the full agent setup (company agents). */
    createAgents?: boolean;
    /** May create a personal agent for themselves. */
    createPersonalAgent?: boolean;
  };
  gitlab: { connectRequired: boolean; needsReconnect: boolean };
  hasUnreadNotifications: boolean;
};

export type UserNotification = {
  id: string;
  kind: string;
  title: string;
  body: string | null;
  resourceType: string | null;
  resourceId: string | null;
  actionUrl: string | null;
  readAt: string | null;
  createdAt: string;
};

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

export type GitlabInstanceSummary = { id: string; baseUrl: string; label: string; status?: string; accessSyncedAt?: string | null; accessSyncError?: string | null };
export type GitlabImportableProject = { id: number; name: string; pathWithNamespace: string; webUrl: string; linkedProjectId: string | null; linkedProjectName: string | null };

export type MyGitlabStatus = {
  instances: Array<{
    instance: GitlabInstanceSummary;
    credential: GitlabCredentialStatus | null;
    required: boolean;
    needsReconnect: boolean;
  }>;
};

export type GitlabProjectLink = {
  id: string;
  gitlabInstanceId: string;
  gitlabProjectId: number;
  pathWithNamespace: string;
  webUrl: string;
  defaultBranch: string | null;
  hasWebhook: boolean;
};

export type UserBudgetStatus = {
  userId: string;
  monthlyCents: number;
  hardStopEnabled: boolean;
  spentCents: number;
  exceeded: boolean;
};

export type AuditLogQuery = {
  action?: string;
  outcome?: "success" | "denied" | "failure";
  actorUserId?: string;
  before?: string;
  limit?: number;
};

export type ProjectAccessMember = {
  id: string;
  subjectType: "user" | "agent";
  subjectId: string;
  role: "project_admin" | "developer" | "viewer" | null;
  subjectDisplayName: string | null;
  subjectAvatarUrl: string | null;
};

function query(params: Record<string, string | number | undefined>) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== "") search.set(key, String(value));
  const text = search.toString();
  return text ? `?${text}` : "";
}

export const multitenantKeys = {
  capabilities: (companyId: string) => ["multitenant", "capabilities", companyId] as const,
  notifications: (companyId: string) => ["multitenant", "notifications", companyId] as const,
  auditLogs: (companyId: string, filters: AuditLogQuery) => ["multitenant", "audit-logs", companyId, filters] as const,
  gitlabMe: (companyId: string) => ["multitenant", "gitlab-me", companyId] as const,
  gitlabInstances: (companyId: string) => ["multitenant", "gitlab-instances", companyId] as const,
  gitlabLinks: (projectId: string) => ["multitenant", "gitlab-links", projectId] as const,
  userBudgets: (companyId: string) => ["multitenant", "user-budgets", companyId] as const,
  myBudget: (companyId: string) => ["multitenant", "my-budget", companyId] as const,
  projectMembers: (projectId: string) => ["multitenant", "project-members", projectId] as const,
};

export const multitenantApi = {
  capabilities: (companyId: string) => api.get<CompanyCapabilities>(`/companies/${companyId}/me/capabilities`),
  notifications: (companyId: string) =>
    api.get<{ notifications: UserNotification[]; unreadCount: number }>(`/companies/${companyId}/me/notifications`),
  markNotificationsRead: (companyId: string, id?: string) =>
    api.post<{ marked: number }>(`/companies/${companyId}/me/notifications/read`, id ? { id } : {}),

  auditLogs: (companyId: string, filters: AuditLogQuery) =>
    api.get<{ entries: AuditLogEntry[]; nextCursor: string | null }>(`/companies/${companyId}/audit-logs${query(filters)}`),

  gitlabMe: (companyId: string) => api.get<MyGitlabStatus>(`/companies/${companyId}/gitlab/me`),
  gitlabInstances: (companyId: string) => api.get<{ instances: GitlabInstanceSummary[] }>(`/companies/${companyId}/gitlab/instances`),
  connectGitlabInstance: (companyId: string, input: { baseUrl: string; label?: string; token: string }) =>
    api.post<{ instance: GitlabInstanceSummary; credential: GitlabCredentialStatus }>(`/companies/${companyId}/gitlab/instances`, input),
  disconnectGitlabInstance: (companyId: string, instanceId: string) =>
    api.delete<{ ok: true }>(`/companies/${companyId}/gitlab/instances/${instanceId}`),
  saveGitlabToken: (companyId: string, instanceId: string, token: string) =>
    api.put<{ credential: GitlabCredentialStatus }>(`/companies/${companyId}/gitlab/instances/${instanceId}/credential`, { token }),
  validateGitlabToken: (companyId: string, instanceId: string) =>
    api.post<{ credential: GitlabCredentialStatus }>(`/companies/${companyId}/gitlab/instances/${instanceId}/credential/validate`, {}),
  removeGitlabToken: (companyId: string, instanceId: string) =>
    api.delete<{ ok: true }>(`/companies/${companyId}/gitlab/instances/${instanceId}/credential`),
  searchGitlabProjects: (companyId: string, instanceId: string, search: string) =>
    api.get<{ projects: Array<{ id: number; pathWithNamespace: string; webUrl: string; defaultBranch: string | null }> }>(
      `/companies/${companyId}/gitlab/instances/${instanceId}/projects${query({ search })}`,
    ),
  gitlabLinks: (projectId: string) => api.get<{ links: GitlabProjectLink[] }>(`/projects/${projectId}/gitlab-links`),
  gitlabImportableProjects: (companyId: string, instanceId: string) =>
    api.get<{ projects: GitlabImportableProject[] }>(`/companies/${companyId}/gitlab/instances/${instanceId}/importable-projects`),
  importGitlabProjects: (companyId: string, instanceId: string, gitlabProjectIds: number[]) =>
    api.post<{ imported: Array<{ gitlabProjectId: number; projectId: string; name: string; webhook: boolean }>; skipped: Array<{ gitlabProjectId: number; reason: string }>; access: { people: number; error: string | null } }>(
      `/companies/${companyId}/gitlab/instances/${instanceId}/import`, { gitlabProjectIds }),
  syncGitlabAccess: (companyId: string, instanceId: string) =>
    api.post<{ error: string | null; people: Array<{ userId: string; status: string; added: number; updated: number; removed: number }> }>(
      `/companies/${companyId}/gitlab/instances/${instanceId}/access-sync`, {}),
  linkGitlabProject: (projectId: string, input: { gitlabInstanceId: string; gitlabProjectId: number }) =>
    api.post<{ link: GitlabProjectLink; webhook: { created: boolean; error?: string } }>(`/projects/${projectId}/gitlab-links`, input),
  unlinkGitlabProject: (projectId: string, linkId: string) => api.delete<{ ok: true }>(`/projects/${projectId}/gitlab-links/${linkId}`),

  userBudgets: (companyId: string) => api.get<{ budgets: UserBudgetStatus[] }>(`/companies/${companyId}/user-budgets`),
  myBudget: (companyId: string) => api.get<{ budget: UserBudgetStatus | null }>(`/companies/${companyId}/user-budgets/me`),
  setUserBudget: (companyId: string, userId: string, input: { monthlyCents: number; hardStopEnabled: boolean }) =>
    api.put<{ budget: UserBudgetStatus }>(`/companies/${companyId}/user-budgets/${encodeURIComponent(userId)}`, input),
  removeUserBudget: (companyId: string, userId: string) =>
    api.delete<{ ok: true }>(`/companies/${companyId}/user-budgets/${encodeURIComponent(userId)}`),

  projectMembers: (projectId: string) => api.get<ProjectAccessMember[]>(`/projects/${projectId}/access-members`),
  addProjectMember: (projectId: string, input: { subjectType: "user"; subjectId: string; role: "project_admin" | "developer" | "viewer"; syncGitlab?: boolean }) =>
    api.post<ProjectAccessMember>(`/projects/${projectId}/access-members`, input),
  setProjectMemberRole: (projectId: string, memberId: string, role: "project_admin" | "developer" | "viewer", syncGitlab = true) =>
    api.patch<ProjectAccessMember & { gitlabWarnings?: string[] }>(`/projects/${projectId}/access-members/${memberId}`, { role, syncGitlab }),
  removeProjectMember: (projectId: string, memberId: string, syncGitlab = true) =>
    api.delete<ProjectAccessMember & { gitlabWarnings?: string[] }>(`/projects/${projectId}/access-members/${memberId}${syncGitlab ? "" : "?gitlab=false"}`),
};

/** better-auth account endpoints (password reset, 2FA, sessions). Bodies never echo secrets back into logs. */
async function authPost<T>(path: string, body: Record<string, unknown>): Promise<T> {
  const res = await fetch(`/api/auth${path}`, {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok) {
    const message = (payload as { message?: string; error?: string } | null)?.message
      ?? (payload as { error?: string } | null)?.error
      ?? `Request failed (${res.status})`;
    throw new Error(message);
  }
  return payload as T;
}

export const accountSecurityApi = {
  requestPasswordReset: (email: string) =>
    authPost<{ status?: boolean }>("/request-password-reset", { email, redirectTo: `${window.location.origin}/auth/reset-password` }),
  resetPassword: (token: string, newPassword: string) => authPost<{ status?: boolean }>("/reset-password", { token, newPassword }),
  enableTwoFactor: (password: string) => authPost<{ totpURI: string; backupCodes: string[] }>("/two-factor/enable", { password }),
  verifyTotp: (code: string, trustDevice = false) => authPost<unknown>("/two-factor/verify-totp", { code, trustDevice }),
  verifyBackupCode: (code: string) => authPost<unknown>("/two-factor/verify-backup-code", { code }),
  disableTwoFactor: (password: string) => authPost<unknown>("/two-factor/disable", { password }),
  revokeOtherSessions: () => authPost<unknown>("/revoke-other-sessions", {}),
};
