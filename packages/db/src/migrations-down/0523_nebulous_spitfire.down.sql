-- Reverts 0523_nebulous_spitfire: removes integration runtime state and the maintenance deadline.
DROP INDEX IF EXISTS "integrations_maintenance_idx";
--> statement-breakpoint
ALTER TABLE "integrations" DROP COLUMN IF EXISTS "next_maintenance_at";
--> statement-breakpoint
ALTER TABLE "integrations" DROP COLUMN IF EXISTS "state";
