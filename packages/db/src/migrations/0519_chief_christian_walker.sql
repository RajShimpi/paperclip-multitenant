CREATE TABLE "user_budget_limits" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"monthly_cents" integer NOT NULL,
	"hard_stop_enabled" boolean DEFAULT true NOT NULL,
	"created_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_budget_limits_amount_check" CHECK ("user_budget_limits"."monthly_cents" >= 0)
);
--> statement-breakpoint
ALTER TABLE "user_budget_limits" ADD CONSTRAINT "user_budget_limits_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "user_budget_limits_company_user_uq" ON "user_budget_limits" USING btree ("company_id","user_id");