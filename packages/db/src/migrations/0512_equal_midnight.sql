-- paperclip:migration-compat online_compatible: creates only new tables and a nullable user column; the role-permission seed joins access_roles, which this migration creates and seeds with 9 rows, so no live table is scanned or locked.
CREATE TABLE "access_permissions" (
	"key" text PRIMARY KEY NOT NULL,
	"scope" text NOT NULL,
	"grant_mode" text DEFAULT 'materialized' NOT NULL,
	"description" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "access_permissions_scope_check" CHECK ("access_permissions"."scope" in ('org', 'project')),
	CONSTRAINT "access_permissions_grant_mode_check" CHECK ("access_permissions"."grant_mode" in ('materialized', 'role_live'))
);
--> statement-breakpoint
CREATE TABLE "access_role_permissions" (
	"role_id" uuid NOT NULL,
	"permission_key" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "access_role_permissions_role_id_permission_key_pk" PRIMARY KEY("role_id","permission_key")
);
--> statement-breakpoint
CREATE TABLE "access_roles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid,
	"key" text NOT NULL,
	"scope" text NOT NULL,
	"label" text NOT NULL,
	"is_system" boolean DEFAULT false NOT NULL,
	"project_ceiling" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "access_roles_scope_check" CHECK ("access_roles"."scope" in ('org', 'project'))
);
--> statement-breakpoint
CREATE TABLE "audit_logs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid,
	"actor_type" text NOT NULL,
	"actor_user_id" text,
	"actor_agent_id" uuid,
	"action" text NOT NULL,
	"resource_type" text,
	"resource_id" text,
	"outcome" text DEFAULT 'success' NOT NULL,
	"ip" text,
	"user_agent" text,
	"details" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "audit_logs_actor_type_check" CHECK ("audit_logs"."actor_type" in ('user', 'agent', 'system', 'anonymous')),
	CONSTRAINT "audit_logs_outcome_check" CHECK ("audit_logs"."outcome" in ('success', 'denied', 'failure'))
);
--> statement-breakpoint
CREATE TABLE "auth_identity_providers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"kind" text DEFAULT 'oidc' NOT NULL,
	"issuer" text NOT NULL,
	"client_id" text NOT NULL,
	"client_secret_id" uuid,
	"enabled" boolean DEFAULT false NOT NULL,
	"created_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "auth_identity_providers_kind_check" CHECK ("auth_identity_providers"."kind" in ('oidc'))
);
--> statement-breakpoint
CREATE TABLE "auth_login_throttle" (
	"key_hash" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"failed_count" integer DEFAULT 0 NOT NULL,
	"window_started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"locked_until" timestamp with time zone,
	"lockout_count" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "auth_login_throttle_kind_check" CHECK ("auth_login_throttle"."kind" in ('login_email', 'login_ip', 'invite_ip'))
);
--> statement-breakpoint
CREATE TABLE "two_factor" (
	"id" text PRIMARY KEY NOT NULL,
	"secret" text NOT NULL,
	"backup_codes" text NOT NULL,
	"user_id" text NOT NULL,
	"verified" boolean DEFAULT true,
	"failed_verification_count" integer DEFAULT 0,
	"locked_until" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "two_factor_enabled" boolean DEFAULT false;--> statement-breakpoint
ALTER TABLE "access_role_permissions" ADD CONSTRAINT "access_role_permissions_role_id_access_roles_id_fk" FOREIGN KEY ("role_id") REFERENCES "public"."access_roles"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access_role_permissions" ADD CONSTRAINT "access_role_permissions_permission_key_access_permissions_key_fk" FOREIGN KEY ("permission_key") REFERENCES "public"."access_permissions"("key") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "access_roles" ADD CONSTRAINT "access_roles_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "auth_identity_providers" ADD CONSTRAINT "auth_identity_providers_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "two_factor" ADD CONSTRAINT "two_factor_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "access_role_permissions_permission_idx" ON "access_role_permissions" USING btree ("permission_key");--> statement-breakpoint
CREATE UNIQUE INDEX "access_roles_system_key_uq" ON "access_roles" USING btree ("scope","key") WHERE "access_roles"."company_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "access_roles_company_key_uq" ON "access_roles" USING btree ("company_id","scope","key") WHERE "access_roles"."company_id" is not null;--> statement-breakpoint
CREATE INDEX "audit_logs_company_created_idx" ON "audit_logs" USING btree ("company_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "audit_logs_company_action_idx" ON "audit_logs" USING btree ("company_id","action","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "audit_logs_actor_user_idx" ON "audit_logs" USING btree ("actor_user_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "auth_identity_providers_company_issuer_uq" ON "auth_identity_providers" USING btree ("company_id","issuer");--> statement-breakpoint
CREATE INDEX "auth_login_throttle_updated_idx" ON "auth_login_throttle" USING btree ("updated_at");--> statement-breakpoint
CREATE INDEX "two_factor_user_idx" ON "two_factor" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "two_factor_secret_idx" ON "two_factor" USING btree ("secret");
--> statement-breakpoint
-- Seed: system roles and the default permission matrix (generated from @paperclipai/shared access-roles.ts).
INSERT INTO "access_permissions" ("key", "scope", "grant_mode") VALUES
  ('agents:create', 'org', 'materialized'),
  ('agents:read', 'org', 'materialized'),
  ('agents:configure', 'org', 'materialized'),
  ('agents:suggest-changes', 'org', 'materialized'),
  ('skills:create', 'org', 'materialized'),
  ('skills:suggest-changes', 'org', 'materialized'),
  ('environments:manage', 'org', 'materialized'),
  ('tools:admin', 'org', 'materialized'),
  ('tools:manage_connections', 'org', 'materialized'),
  ('tools:manage_profiles', 'org', 'materialized'),
  ('tools:view_audit', 'org', 'materialized'),
  ('audit:view_agent_actions', 'org', 'materialized'),
  ('commentary:view', 'org', 'materialized'),
  ('tools:use', 'org', 'materialized'),
  ('tools:manage_runtime', 'org', 'materialized'),
  ('inbox:manage', 'org', 'materialized'),
  ('users:invite', 'org', 'materialized'),
  ('users:manage_permissions', 'org', 'materialized'),
  ('tasks:assign', 'org', 'materialized'),
  ('tasks:assign_scope', 'org', 'materialized'),
  ('tasks:manage_active_checkouts', 'org', 'materialized'),
  ('tasks:retry', 'org', 'materialized'),
  ('joins:approve', 'org', 'materialized'),
  ('org:settings_manage', 'org', 'role_live'),
  ('users:list', 'org', 'role_live'),
  ('projects:create', 'org', 'role_live'),
  ('projects:read_all', 'org', 'role_live'),
  ('budgets:manage', 'org', 'role_live'),
  ('costs:view_all', 'org', 'role_live'),
  ('audit:view', 'org', 'role_live'),
  ('integrations:manage', 'org', 'role_live'),
  ('project:read', 'project', 'role_live'),
  ('project:update', 'project', 'role_live'),
  ('project:members_manage', 'project', 'role_live'),
  ('project:invite', 'project', 'role_live'),
  ('project:issues_read', 'project', 'role_live'),
  ('project:issues_write', 'project', 'role_live'),
  ('project:issues_checkout', 'project', 'role_live'),
  ('project:agents_read', 'project', 'role_live'),
  ('project:agents_invoke', 'project', 'role_live'),
  ('project:runs_read', 'project', 'role_live'),
  ('project:costs_read', 'project', 'role_live'),
  ('project:integrations_use', 'project', 'role_live'),
  ('project:gitlab_link_repo', 'project', 'role_live');--> statement-breakpoint
INSERT INTO "access_roles" ("key", "scope", "label", "is_system", "project_ceiling") VALUES
  ('owner', 'org', 'Owner', true, NULL),
  ('admin', 'org', 'Admin', true, NULL),
  ('operator', 'org', 'Operator', true, NULL),
  ('manager', 'org', 'Manager', true, 'project_admin'),
  ('project_member', 'org', 'Member', true, 'developer'),
  ('viewer', 'org', 'Viewer', true, 'viewer'),
  ('project_admin', 'project', 'Project admin', true, NULL),
  ('developer', 'project', 'Developer', true, NULL),
  ('viewer', 'project', 'Viewer', true, NULL);--> statement-breakpoint
INSERT INTO "access_role_permissions" ("role_id", "permission_key")
SELECT r."id", v.permission_key
FROM (VALUES
  ('org', 'owner', 'agents:create'),
  ('org', 'owner', 'agents:configure'),
  ('org', 'owner', 'skills:create'),
  ('org', 'owner', 'environments:manage'),
  ('org', 'owner', 'users:invite'),
  ('org', 'owner', 'users:manage_permissions'),
  ('org', 'owner', 'tasks:assign'),
  ('org', 'owner', 'joins:approve'),
  ('org', 'owner', 'tools:manage_connections'),
  ('org', 'owner', 'tools:manage_runtime'),
  ('org', 'owner', 'tools:use'),
  ('org', 'owner', 'tools:admin'),
  ('org', 'owner', 'commentary:view'),
  ('org', 'owner', 'org:settings_manage'),
  ('org', 'owner', 'users:list'),
  ('org', 'owner', 'projects:create'),
  ('org', 'owner', 'projects:read_all'),
  ('org', 'owner', 'budgets:manage'),
  ('org', 'owner', 'costs:view_all'),
  ('org', 'owner', 'audit:view'),
  ('org', 'owner', 'integrations:manage'),
  ('org', 'admin', 'agents:create'),
  ('org', 'admin', 'agents:configure'),
  ('org', 'admin', 'skills:create'),
  ('org', 'admin', 'environments:manage'),
  ('org', 'admin', 'users:invite'),
  ('org', 'admin', 'tasks:assign'),
  ('org', 'admin', 'joins:approve'),
  ('org', 'admin', 'tools:manage_connections'),
  ('org', 'admin', 'tools:manage_runtime'),
  ('org', 'admin', 'tools:use'),
  ('org', 'admin', 'tools:admin'),
  ('org', 'admin', 'commentary:view'),
  ('org', 'admin', 'org:settings_manage'),
  ('org', 'admin', 'users:list'),
  ('org', 'admin', 'projects:create'),
  ('org', 'admin', 'projects:read_all'),
  ('org', 'admin', 'budgets:manage'),
  ('org', 'admin', 'costs:view_all'),
  ('org', 'admin', 'audit:view'),
  ('org', 'admin', 'integrations:manage'),
  ('org', 'operator', 'agents:create'),
  ('org', 'operator', 'agents:configure'),
  ('org', 'operator', 'skills:create'),
  ('org', 'operator', 'environments:manage'),
  ('org', 'operator', 'users:invite'),
  ('org', 'operator', 'tasks:assign'),
  ('org', 'operator', 'tools:manage_connections'),
  ('org', 'operator', 'tools:manage_profiles'),
  ('org', 'operator', 'tools:manage_runtime'),
  ('org', 'operator', 'tools:use'),
  ('org', 'operator', 'tools:admin'),
  ('org', 'operator', 'tools:view_audit'),
  ('org', 'operator', 'audit:view_agent_actions'),
  ('org', 'operator', 'commentary:view'),
  ('org', 'operator', 'users:list'),
  ('org', 'operator', 'projects:create'),
  ('org', 'operator', 'projects:read_all'),
  ('org', 'manager', 'tasks:assign'),
  ('org', 'manager', 'tools:use'),
  ('org', 'manager', 'commentary:view'),
  ('org', 'project_member', 'tasks:assign'),
  ('org', 'project_member', 'tools:use'),
  ('org', 'project_member', 'commentary:view'),
  ('org', 'viewer', 'commentary:view'),
  ('project', 'project_admin', 'project:read'),
  ('project', 'project_admin', 'project:update'),
  ('project', 'project_admin', 'project:members_manage'),
  ('project', 'project_admin', 'project:invite'),
  ('project', 'project_admin', 'project:issues_read'),
  ('project', 'project_admin', 'project:issues_write'),
  ('project', 'project_admin', 'project:issues_checkout'),
  ('project', 'project_admin', 'project:agents_read'),
  ('project', 'project_admin', 'project:agents_invoke'),
  ('project', 'project_admin', 'project:runs_read'),
  ('project', 'project_admin', 'project:costs_read'),
  ('project', 'project_admin', 'project:integrations_use'),
  ('project', 'project_admin', 'project:gitlab_link_repo'),
  ('project', 'developer', 'project:read'),
  ('project', 'developer', 'project:issues_read'),
  ('project', 'developer', 'project:issues_write'),
  ('project', 'developer', 'project:issues_checkout'),
  ('project', 'developer', 'project:agents_read'),
  ('project', 'developer', 'project:agents_invoke'),
  ('project', 'developer', 'project:runs_read'),
  ('project', 'developer', 'project:costs_read'),
  ('project', 'developer', 'project:integrations_use'),
  ('project', 'viewer', 'project:read'),
  ('project', 'viewer', 'project:issues_read'),
  ('project', 'viewer', 'project:agents_read'),
  ('project', 'viewer', 'project:runs_read')
) AS v(scope, role_key, permission_key)
JOIN "access_roles" r ON r."company_id" IS NULL AND r."scope" = v.scope AND r."key" = v.role_key;
