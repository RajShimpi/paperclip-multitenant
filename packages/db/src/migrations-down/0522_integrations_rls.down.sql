-- Reverts 0522_integrations_rls.
DROP POLICY IF EXISTS "integrations_tenant_isolation" ON "integrations";
--> statement-breakpoint
DROP POLICY IF EXISTS "integrations_app_full" ON "integrations";
--> statement-breakpoint
ALTER TABLE "integrations" DISABLE ROW LEVEL SECURITY;
--> statement-breakpoint
DROP POLICY IF EXISTS "integration_permissions_tenant_isolation" ON "integration_permissions";
--> statement-breakpoint
DROP POLICY IF EXISTS "integration_permissions_app_full" ON "integration_permissions";
--> statement-breakpoint
ALTER TABLE "integration_permissions" DISABLE ROW LEVEL SECURITY;
--> statement-breakpoint
DROP POLICY IF EXISTS "integration_events_tenant_isolation" ON "integration_events";
--> statement-breakpoint
DROP POLICY IF EXISTS "integration_events_app_full" ON "integration_events";
--> statement-breakpoint
ALTER TABLE "integration_events" DISABLE ROW LEVEL SECURITY;
--> statement-breakpoint
DROP POLICY IF EXISTS "outbound_messages_tenant_isolation" ON "outbound_messages";
--> statement-breakpoint
DROP POLICY IF EXISTS "outbound_messages_app_full" ON "outbound_messages";
--> statement-breakpoint
ALTER TABLE "outbound_messages" DISABLE ROW LEVEL SECURITY;
--> statement-breakpoint
DROP POLICY IF EXISTS "integration_links_tenant_isolation" ON "integration_links";
--> statement-breakpoint
DROP POLICY IF EXISTS "integration_links_app_full" ON "integration_links";
--> statement-breakpoint
ALTER TABLE "integration_links" DISABLE ROW LEVEL SECURITY;
