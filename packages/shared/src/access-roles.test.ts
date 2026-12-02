import { describe, expect, it } from "vitest";
import {
  DEFAULT_ORG_ROLE_MATRIX,
  DEFAULT_PROJECT_ROLE_MATRIX,
  ORG_ACCESS_ROLE_KEYS,
  PROJECT_PERMISSION_KEYS,
  ROLE_LIVE_PERMISSION_KEYS,
  effectiveProjectRole,
  isProjectScopedOrgRole,
} from "./access-roles.js";
import { PERMISSION_KEYS } from "./constants.js";

describe("access role matrix", () => {
  it("only names known permission keys", () => {
    const orgKeys = new Set<string>(PERMISSION_KEYS);
    for (const [role, def] of Object.entries(DEFAULT_ORG_ROLE_MATRIX)) {
      for (const key of def.permissions) expect(orgKeys.has(key), `${role}:${key}`).toBe(true);
    }
    const projectKeys = new Set<string>(PROJECT_PERMISSION_KEYS);
    for (const [role, def] of Object.entries(DEFAULT_PROJECT_ROLE_MATRIX)) {
      for (const key of def.permissions) expect(projectKeys.has(key), `${role}:${key}`).toBe(true);
    }
    // Project keys never collide with org keys (both live in access_permissions).
    for (const key of PROJECT_PERMISSION_KEYS) expect(orgKeys.has(key)).toBe(false);
  });

  it("gives every governance key to owner and admin only, and no governance keys to project-scoped roles", () => {
    for (const key of ROLE_LIVE_PERMISSION_KEYS) {
      expect(DEFAULT_ORG_ROLE_MATRIX.owner.permissions).toContain(key);
      expect(DEFAULT_ORG_ROLE_MATRIX.admin.permissions).toContain(key);
      for (const role of ["manager", "project_member", "viewer"] as const) {
        expect(DEFAULT_ORG_ROLE_MATRIX[role].permissions).not.toContain(key);
      }
    }
    expect(DEFAULT_ORG_ROLE_MATRIX.operator.permissions).not.toContain("audit:view");
    expect(DEFAULT_ORG_ROLE_MATRIX.operator.permissions).not.toContain("org:settings_manage");
    expect(DEFAULT_ORG_ROLE_MATRIX.viewer.permissions).toEqual(["commentary:view"]);
  });

  it("caps project roles by the org role's ceiling", () => {
    expect(effectiveProjectRole("owner", "viewer")).toBe("project_admin");
    expect(effectiveProjectRole("operator", null)).toBe("project_admin");
    expect(effectiveProjectRole("manager", "viewer")).toBe("project_admin");
    expect(effectiveProjectRole("project_member", "project_admin")).toBe("developer");
    expect(effectiveProjectRole("project_member", "viewer")).toBe("viewer");
    expect(effectiveProjectRole("project_member", null)).toBe("developer");
    expect(effectiveProjectRole("viewer", "developer")).toBe("viewer");
    expect(ORG_ACCESS_ROLE_KEYS.filter(isProjectScopedOrgRole)).toEqual(["manager", "project_member", "viewer"]);
  });

  it("keeps project viewers read-only", () => {
    const viewer = new Set<string>(DEFAULT_PROJECT_ROLE_MATRIX.viewer.permissions);
    for (const key of ["project:issues_write", "project:issues_checkout", "project:agents_invoke", "project:update"]) {
      expect(viewer.has(key)).toBe(false);
    }
  });
});
