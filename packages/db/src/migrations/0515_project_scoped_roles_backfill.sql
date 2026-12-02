-- paperclip:migration-compat online_compatible: data-only insert into project_access_members, bounded by viewers times open projects; the previous release reads these rows only for private projects, so its behaviour does not change.
-- Phase 3 viewer backfill (docs/MULTITENANT_PLAN.md, viewer decision 2026-12-01).
--
-- 'viewer' becomes read-only on assigned projects. Existing viewers are assigned
-- as project viewers on every open project they can read today, so they keep
-- what they see. New projects need explicit assignment. (The stored role
-- 'member' keeps meaning 'operator'; the new project-scoped role is 'project_member'.)
INSERT INTO "project_access_members" ("company_id", "project_id", "subject_type", "subject_id", "role")
SELECT p."company_id", p."id", 'user', cm."principal_id", 'viewer'
FROM "company_memberships" cm
JOIN "projects" p ON p."company_id" = cm."company_id"
WHERE cm."principal_type" = 'user'
  AND cm."status" = 'active'
  AND cm."membership_role" = 'viewer'
  AND p."visibility" = 'open'
ON CONFLICT ("project_id", "subject_type", "subject_id") DO NOTHING;
