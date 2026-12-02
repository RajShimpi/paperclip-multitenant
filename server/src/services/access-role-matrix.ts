import { and, eq, isNull } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { accessPermissions, accessRolePermissions, accessRoles } from "@paperclipai/db";
import type { AccessPermissionGrantMode, ProjectAccessRoleKey } from "@paperclipai/shared";

/**
 * The role → permission matrix, read from `access_roles` /
 * `access_role_permissions` / `access_permissions` (seeded by migration 0512).
 *
 * The matrix changes only when an admin edits roles, which is rare, while it is
 * read on many authorization checks. It is cached process-wide for
 * ACCESS_ROLE_MATRIX_TTL_MS. Authorization services are often built on a
 * per-request transaction, so caching per handle would reload on almost every
 * request. A role edit calls `invalidateAccessRoleMatrix`, and other server
 * instances pick the change up within the TTL.
 */

export const ACCESS_ROLE_MATRIX_TTL_MS = 60_000;

export type AccessRoleMatrix = {
  orgRoles: ReadonlyMap<string, { projectCeiling: ProjectAccessRoleKey | null; permissions: ReadonlySet<string> }>;
  projectRoles: ReadonlyMap<string, ReadonlySet<string>>;
  grantModes: ReadonlyMap<string, AccessPermissionGrantMode>;
};

type Entry = { loadedAt: number; matrix: Promise<AccessRoleMatrix> };
type MatrixDb = Pick<Db, "select">;
let cached: Entry | null = null;

async function loadAccessRoleMatrix(db: MatrixDb): Promise<AccessRoleMatrix> {
  const [roleRows, permissionRows] = await Promise.all([
    db
      .select({
        key: accessRoles.key,
        scope: accessRoles.scope,
        projectCeiling: accessRoles.projectCeiling,
        permissionKey: accessRolePermissions.permissionKey,
      })
      .from(accessRoles)
      .leftJoin(accessRolePermissions, eq(accessRolePermissions.roleId, accessRoles.id))
      .where(and(isNull(accessRoles.companyId))),
    db.select({ key: accessPermissions.key, grantMode: accessPermissions.grantMode }).from(accessPermissions),
  ]);
  const orgRoles = new Map<string, { projectCeiling: ProjectAccessRoleKey | null; permissions: Set<string> }>();
  const projectRoles = new Map<string, Set<string>>();
  for (const row of roleRows) {
    if (row.scope === "org") {
      const entry = orgRoles.get(row.key) ?? {
        projectCeiling: (row.projectCeiling as ProjectAccessRoleKey | null) ?? null,
        permissions: new Set<string>(),
      };
      if (row.permissionKey) entry.permissions.add(row.permissionKey);
      orgRoles.set(row.key, entry);
    } else if (row.scope === "project") {
      const entry = projectRoles.get(row.key) ?? new Set<string>();
      if (row.permissionKey) entry.add(row.permissionKey);
      projectRoles.set(row.key, entry);
    }
  }
  return {
    orgRoles,
    projectRoles,
    grantModes: new Map(permissionRows.map((row) => [row.key, row.grantMode as AccessPermissionGrantMode])),
  };
}

export function getAccessRoleMatrix(db: MatrixDb, now: number = Date.now()): Promise<AccessRoleMatrix> {
  if (cached && now - cached.loadedAt < ACCESS_ROLE_MATRIX_TTL_MS) return cached.matrix;
  const matrix = loadAccessRoleMatrix(db);
  const entry = { loadedAt: now, matrix };
  cached = entry;
  matrix.catch(() => {
    if (cached === entry) cached = null;
  });
  return matrix;
}

export function invalidateAccessRoleMatrix(): void {
  cached = null;
}

/** Whether an org role's matrix row includes a permission key. Unknown roles allow nothing. */
export function orgRoleAllows(matrix: AccessRoleMatrix, role: string | null | undefined, permissionKey: string): boolean {
  if (!role) return false;
  return matrix.orgRoles.get(role)?.permissions.has(permissionKey) ?? false;
}

export function projectRoleAllows(matrix: AccessRoleMatrix, role: string | null | undefined, permissionKey: string): boolean {
  if (!role) return false;
  return matrix.projectRoles.get(role)?.has(permissionKey) ?? false;
}
