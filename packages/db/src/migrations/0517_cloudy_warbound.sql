CREATE TABLE "gitlab_instances" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"base_url" text NOT NULL,
	"label" text NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"created_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gitlab_instances_status_check" CHECK ("gitlab_instances"."status" in ('active', 'disabled'))
);
--> statement-breakpoint
CREATE TABLE "gitlab_project_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"gitlab_instance_id" uuid NOT NULL,
	"gitlab_project_id" integer NOT NULL,
	"path_with_namespace" text NOT NULL,
	"web_url" text NOT NULL,
	"http_url_to_repo" text,
	"default_branch" text,
	"gitlab_webhook_id" integer,
	"webhook_secret_ciphertext" jsonb,
	"linked_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "gitlab_webhook_deliveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"link_id" uuid NOT NULL,
	"delivery_id" text NOT NULL,
	"event_name" text NOT NULL,
	"verified_by" text NOT NULL,
	"summary" jsonb,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gitlab_webhook_deliveries_verified_by_check" CHECK ("gitlab_webhook_deliveries"."verified_by" in ('signature', 'secret_token'))
);
--> statement-breakpoint
CREATE TABLE "user_gitlab_credentials" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"gitlab_instance_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"credential_ciphertext" jsonb NOT NULL,
	"token_kind" text DEFAULT 'personal' NOT NULL,
	"token_last4" text NOT NULL,
	"gitlab_user_id" integer,
	"gitlab_username" text,
	"scopes" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"expires_at" timestamp with time zone,
	"status" text DEFAULT 'active' NOT NULL,
	"last_validated_at" timestamp with time zone,
	"last_error_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_gitlab_credentials_token_kind_check" CHECK ("user_gitlab_credentials"."token_kind" in ('personal', 'project', 'group', 'oauth')),
	CONSTRAINT "user_gitlab_credentials_status_check" CHECK ("user_gitlab_credentials"."status" in ('active', 'expired', 'revoked', 'invalid', 'insufficient'))
);
--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "acting_user_id" text;--> statement-breakpoint
ALTER TABLE "gitlab_instances" ADD CONSTRAINT "gitlab_instances_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gitlab_project_links" ADD CONSTRAINT "gitlab_project_links_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gitlab_project_links" ADD CONSTRAINT "gitlab_project_links_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gitlab_project_links" ADD CONSTRAINT "gitlab_project_links_gitlab_instance_id_gitlab_instances_id_fk" FOREIGN KEY ("gitlab_instance_id") REFERENCES "public"."gitlab_instances"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gitlab_webhook_deliveries" ADD CONSTRAINT "gitlab_webhook_deliveries_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gitlab_webhook_deliveries" ADD CONSTRAINT "gitlab_webhook_deliveries_link_id_gitlab_project_links_id_fk" FOREIGN KEY ("link_id") REFERENCES "public"."gitlab_project_links"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_gitlab_credentials" ADD CONSTRAINT "user_gitlab_credentials_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_gitlab_credentials" ADD CONSTRAINT "user_gitlab_credentials_gitlab_instance_id_gitlab_instances_id_fk" FOREIGN KEY ("gitlab_instance_id") REFERENCES "public"."gitlab_instances"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_gitlab_credentials" ADD CONSTRAINT "user_gitlab_credentials_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "gitlab_instances_company_base_url_uq" ON "gitlab_instances" USING btree ("company_id","base_url");--> statement-breakpoint
CREATE UNIQUE INDEX "gitlab_project_links_project_gitlab_uq" ON "gitlab_project_links" USING btree ("project_id","gitlab_instance_id","gitlab_project_id");--> statement-breakpoint
CREATE INDEX "gitlab_project_links_company_instance_idx" ON "gitlab_project_links" USING btree ("company_id","gitlab_instance_id");--> statement-breakpoint
CREATE UNIQUE INDEX "gitlab_webhook_deliveries_link_delivery_uq" ON "gitlab_webhook_deliveries" USING btree ("link_id","delivery_id");--> statement-breakpoint
CREATE INDEX "gitlab_webhook_deliveries_company_received_idx" ON "gitlab_webhook_deliveries" USING btree ("company_id","received_at");--> statement-breakpoint
CREATE UNIQUE INDEX "user_gitlab_credentials_instance_user_uq" ON "user_gitlab_credentials" USING btree ("gitlab_instance_id","user_id");--> statement-breakpoint
CREATE INDEX "user_gitlab_credentials_company_user_idx" ON "user_gitlab_credentials" USING btree ("company_id","user_id");