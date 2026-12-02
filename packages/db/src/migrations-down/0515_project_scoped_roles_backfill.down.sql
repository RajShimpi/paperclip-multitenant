-- Reverts 0515_project_scoped_roles_backfill: removes the project viewer rows it
-- added for existing viewers, identified as viewer-role rows on open projects held
-- by company viewers. Rows an admin later added with the same shape are removed too.
DELETE FROM "project_access_members" pam
USING "company_memberships" cm, "projects" p
WHERE pam."subject_type" = 'user' AND pam."role" = 'viewer'
  AND cm."company_id" = pam."company_id" AND cm."principal_type" = 'user'
  AND cm."principal_id" = pam."subject_id" AND cm."membership_role" = 'viewer'
  AND p."id" = pam."project_id" AND p."visibility" = 'open';
