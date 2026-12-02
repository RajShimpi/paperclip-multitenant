-- Reverts 0521_smiling_steel_serpent: removes the integration framework tables (0522 must be rolled back first).
DROP TABLE IF EXISTS "integration_links";
--> statement-breakpoint
DROP TABLE IF EXISTS "outbound_messages";
--> statement-breakpoint
DROP TABLE IF EXISTS "integration_events";
--> statement-breakpoint
DROP TABLE IF EXISTS "integration_permissions";
--> statement-breakpoint
DROP TABLE IF EXISTS "integrations";
