-- Reverts 0512_equal_midnight (role matrix, auth security tables, audit_logs, user.two_factor_enabled).
-- Roll back 0513 first. Dropping audit_logs discards the security audit trail;
-- export it before rolling back if you need to keep it.
DROP TABLE IF EXISTS "access_role_permissions";
--> statement-breakpoint
DROP TABLE IF EXISTS "access_roles";
--> statement-breakpoint
DROP TABLE IF EXISTS "access_permissions";
--> statement-breakpoint
DROP TABLE IF EXISTS "audit_logs";
--> statement-breakpoint
DROP TABLE IF EXISTS "auth_identity_providers";
--> statement-breakpoint
DROP TABLE IF EXISTS "auth_login_throttle";
--> statement-breakpoint
DROP TABLE IF EXISTS "two_factor";
--> statement-breakpoint
ALTER TABLE "user" DROP COLUMN IF EXISTS "two_factor_enabled";
