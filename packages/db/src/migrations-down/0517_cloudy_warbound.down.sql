-- Reverts 0517_cloudy_warbound. Roll back 0518 first. Discards GitLab instances,
-- every person's stored GitLab token, project links and webhook deliveries.
DROP TABLE IF EXISTS "gitlab_webhook_deliveries";
--> statement-breakpoint
DROP TABLE IF EXISTS "gitlab_project_links";
--> statement-breakpoint
DROP TABLE IF EXISTS "user_gitlab_credentials";
--> statement-breakpoint
DROP TABLE IF EXISTS "gitlab_instances";
--> statement-breakpoint
ALTER TABLE "agents" DROP COLUMN IF EXISTS "acting_user_id";
