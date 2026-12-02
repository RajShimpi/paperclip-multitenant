-- Reverts 0514_graceful_the_hand. Roll back 0515 first. Discards invite email
-- bindings, send counts, project assignments on invites, and project roles.
DROP TABLE IF EXISTS "invite_project_assignments";
--> statement-breakpoint
ALTER TABLE "project_access_members" DROP CONSTRAINT IF EXISTS "project_access_members_role_check";
--> statement-breakpoint
ALTER TABLE "project_access_members" DROP COLUMN IF EXISTS "role";
--> statement-breakpoint
ALTER TABLE "invites" DROP COLUMN IF EXISTS "send_count";
--> statement-breakpoint
ALTER TABLE "invites" DROP COLUMN IF EXISTS "last_sent_at";
--> statement-breakpoint
ALTER TABLE "invites" DROP COLUMN IF EXISTS "email";
