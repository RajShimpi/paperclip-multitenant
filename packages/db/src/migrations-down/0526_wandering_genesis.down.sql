-- Reverts 0526_wandering_genesis: removes GitLab access sync state. Memberships the sync
-- created stay as ordinary (manual) project members.
DROP TABLE IF EXISTS "gitlab_access_exclusions";
--> statement-breakpoint
ALTER TABLE "project_access_members" DROP CONSTRAINT IF EXISTS "project_access_members_source_check";
--> statement-breakpoint
ALTER TABLE "project_access_members" DROP COLUMN IF EXISTS "source";
--> statement-breakpoint
ALTER TABLE "gitlab_instances" DROP COLUMN IF EXISTS "access_sync_error";
--> statement-breakpoint
ALTER TABLE "gitlab_instances" DROP COLUMN IF EXISTS "next_access_sync_at";
--> statement-breakpoint
ALTER TABLE "gitlab_instances" DROP COLUMN IF EXISTS "access_synced_at";
