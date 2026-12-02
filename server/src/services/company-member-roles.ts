import {
  DEFAULT_ORG_ROLE_MATRIX,
  HUMAN_COMPANY_MEMBERSHIP_ROLES,
  PERMISSION_KEYS,
  isRoleLivePermissionKey,
} from "@paperclipai/shared";
import type { HumanCompanyMembershipRole } from "@paperclipai/shared";

/**
 * Normalizes a stored or requested company role for a person. `member` is the
 * legacy alias for `operator` (Paperclip Cloud tenant sync still writes it). The
 * project-scoped "Member" role is `project_member`.
 */
export function normalizeHumanRole(
  value: unknown,
  fallback: HumanCompanyMembershipRole = "operator"
): HumanCompanyMembershipRole {
  if (value === "member") return "operator";
  return (HUMAN_COMPANY_MEMBERSHIP_ROLES as readonly string[]).includes(value as string)
    ? (value as HumanCompanyMembershipRole)
    : fallback;
}

/**
 * The grant rows a role writes for a member when they join (the "materialized"
 * keys of the role matrix). The governance keys are evaluated live from
 * `access_role_permissions` and are never written as rows. The DB-backed seed
 * test keeps this in step with migration 0512.
 */
export function grantsForHumanRole(
  role: HumanCompanyMembershipRole
): Array<{
  permissionKey: (typeof PERMISSION_KEYS)[number];
  scope: Record<string, unknown> | null;
}> {
  return DEFAULT_ORG_ROLE_MATRIX[role].permissions
    .filter((permissionKey) => !isRoleLivePermissionKey(permissionKey))
    .map((permissionKey) => ({ permissionKey, scope: null }));
}

export function resolveHumanInviteRole(
  defaultsPayload: Record<string, unknown> | null | undefined
): HumanCompanyMembershipRole {
  if (!defaultsPayload || typeof defaultsPayload !== "object") return "operator";
  const scoped = defaultsPayload.human;
  if (!scoped || typeof scoped !== "object" || Array.isArray(scoped)) {
    return "operator";
  }
  return normalizeHumanRole((scoped as Record<string, unknown>).role, "operator");
}
