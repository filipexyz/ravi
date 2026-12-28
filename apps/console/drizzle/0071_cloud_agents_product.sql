-- Idempotent, like 0057-0070: a preview build may apply it to a shared
-- database before it merges. Cloud agents as a product (F0-F4): settings,
-- webhooks, secrets, questions, event triggers, memory, credits, catalog,
-- workers and the Ravi provider (spec console/managed-runtime/claude-managed-agents).
CREATE TABLE IF NOT EXISTS "cloud_agent_memory_stores" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"scope" text NOT NULL,
	"user_id" uuid,
	"provider" text DEFAULT 'anthropic' NOT NULL,
	"provider_memory_store_id" text NOT NULL,
	"credential_id" text,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "cloud_agent_org_settings" (
	"organization_id" uuid PRIMARY KEY NOT NULL,
	"billing_mode" text DEFAULT 'byok' NOT NULL,
	"monthly_cap_usd_cents" integer,
	"paused_at" timestamp with time zone,
	"paused_reason" text,
	"daily_event_runs_cap" integer DEFAULT 200 NOT NULL,
	"webhook_token" text,
	"webhook_secret_encrypted" text,
	"webhook_last_event_at" timestamp with time zone,
	"updated_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "cloud_agent_provider_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"session_id" uuid NOT NULL,
	"sequence" integer NOT NULL,
	"source_event_id" text NOT NULL,
	"event_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "cloud_agent_provider_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"provider" text DEFAULT 'ravi' NOT NULL,
	"sandbox_id" text,
	"callback_token_hash" text NOT NULL,
	"spec_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" text DEFAULT 'rescheduling' NOT NULL,
	"usage_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"inbox_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"outputs_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"event_count" integer DEFAULT 0 NOT NULL,
	"last_seen_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "cloud_agent_questions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"provider_event_id" text NOT NULL,
	"question_encrypted" text NOT NULL,
	"options_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"answer_encrypted" text,
	"answered_by_user_id" uuid,
	"answered_at" timestamp with time zone,
	"inbox_item_id" uuid,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "cloud_agent_secrets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"project_id" uuid,
	"name" text NOT NULL,
	"value_encrypted" text NOT NULL,
	"value_hint" text,
	"allowed_hosts_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_by_user_id" uuid,
	"updated_by_user_id" uuid,
	"last_used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "cloud_agent_trigger_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"trigger_id" uuid NOT NULL,
	"organization_id" uuid NOT NULL,
	"inbox_item_id" uuid,
	"dedupe_key" text NOT NULL,
	"event_type" text NOT NULL,
	"summary_encrypted" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"drop_reason" text,
	"run_id" uuid,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "cloud_agent_triggers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"actor_user_id" uuid NOT NULL,
	"source" text NOT NULL,
	"filter_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"prompt_encrypted" text NOT NULL,
	"delivery_json" jsonb,
	"enabled" boolean DEFAULT true NOT NULL,
	"daily_cap" integer DEFAULT 20 NOT NULL,
	"batch_window_seconds" integer DEFAULT 60 NOT NULL,
	"dedupe_window_seconds" integer DEFAULT 600 NOT NULL,
	"budget_usd_cents" integer,
	"fired_day" text,
	"fired_today" integer DEFAULT 0 NOT NULL,
	"last_fired_at" timestamp with time zone,
	"last_run_id" uuid,
	"paused_reason" text,
	"warned_day" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "cloud_agent_webhook_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"event_id" text NOT NULL,
	"event_type" text NOT NULL,
	"resource_id" text,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "cloud_agent_workers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"installation_id" uuid NOT NULL,
	"provider_environment_id" text NOT NULL,
	"status" text DEFAULT 'waiting_key' NOT NULL,
	"last_seen_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "cloud_catalog_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"publisher_organization_id" uuid NOT NULL,
	"library_item_id" uuid NOT NULL,
	"library_version_id" uuid NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"summary" text NOT NULL,
	"sector" text,
	"manifest_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"manifest_hash" text NOT NULL,
	"status" text DEFAULT 'listed' NOT NULL,
	"curated_by_user_id" uuid,
	"curated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "cloud_catalog_installs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"entry_id" uuid,
	"pack_id" uuid,
	"publisher_organization_id" uuid,
	"agent_ids_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"installed_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "cloud_catalog_packs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"publisher_organization_id" uuid NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"summary" text NOT NULL,
	"sector" text,
	"entry_ids_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"revenue_share_bps" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'listed' NOT NULL,
	"curated_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "cloud_credit_ledger" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"organization_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"amount_brl_cents" integer NOT NULL,
	"usd_micros" bigint,
	"fx_rate" text,
	"run_id" uuid,
	"external_ref" text,
	"payment_url" text,
	"pix_copy_paste" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"note" text,
	"created_by_user_id" uuid,
	"idempotency_key" text NOT NULL,
	"posted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "cloud_agent_runs" ADD COLUMN IF NOT EXISTS "delivery_json" jsonb;
--> statement-breakpoint
ALTER TABLE "cloud_agent_runs" ADD COLUMN IF NOT EXISTS "delivered_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "cloud_agent_runs" ADD COLUMN IF NOT EXISTS "trigger_id" uuid;
--> statement-breakpoint
ALTER TABLE "cloud_agent_runs" ADD COLUMN IF NOT EXISTS "thread_key" text;
--> statement-breakpoint
ALTER TABLE "cloud_agent_runs" ADD COLUMN IF NOT EXISTS "files_json" jsonb DEFAULT '[]'::jsonb NOT NULL;
--> statement-breakpoint
ALTER TABLE "cloud_agent_runs" ADD COLUMN IF NOT EXISTS "outcome_json" jsonb;
--> statement-breakpoint
ALTER TABLE "cloud_agent_runs" ADD COLUMN IF NOT EXISTS "billing_mode" text DEFAULT 'byok' NOT NULL;
--> statement-breakpoint
ALTER TABLE "cloud_agent_runs" ADD COLUMN IF NOT EXISTS "charged_brl_cents" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "cloud_agent_schedules" ADD COLUMN IF NOT EXISTS "delivery_json" jsonb;
--> statement-breakpoint
ALTER TABLE "cloud_agents" ADD COLUMN IF NOT EXISTS "monthly_cap_usd_cents" integer;
--> statement-breakpoint
ALTER TABLE "cloud_agents" ADD COLUMN IF NOT EXISTS "paused_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "cloud_agents" ADD COLUMN IF NOT EXISTS "paused_reason" text;
--> statement-breakpoint
ALTER TABLE "cloud_agents" ADD COLUMN IF NOT EXISTS "manifest_json" jsonb;
--> statement-breakpoint
ALTER TABLE "cloud_agents" ADD COLUMN IF NOT EXISTS "manifest_hash" text;
--> statement-breakpoint
ALTER TABLE "cloud_agents" ADD COLUMN IF NOT EXISTS "manifest_approved_hash" text;
--> statement-breakpoint
ALTER TABLE "cloud_agents" ADD COLUMN IF NOT EXISTS "manifest_approved_by_user_id" uuid;
--> statement-breakpoint
ALTER TABLE "cloud_agents" ADD COLUMN IF NOT EXISTS "manifest_approved_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "cloud_agents" ADD COLUMN IF NOT EXISTS "placement" text DEFAULT 'cloud' NOT NULL;
--> statement-breakpoint
ALTER TABLE "cloud_agents" ADD COLUMN IF NOT EXISTS "placement_installation_id" uuid;
--> statement-breakpoint
ALTER TABLE "cloud_agents" ADD COLUMN IF NOT EXISTS "catalog_entry_id" uuid;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_agent_memory_stores" ADD CONSTRAINT "cloud_agent_memory_stores_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_agent_memory_stores" ADD CONSTRAINT "cloud_agent_memory_stores_agent_id_cloud_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."cloud_agents"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_agent_memory_stores" ADD CONSTRAINT "cloud_agent_memory_stores_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_agent_org_settings" ADD CONSTRAINT "cloud_agent_org_settings_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_agent_org_settings" ADD CONSTRAINT "cloud_agent_org_settings_updated_by_user_id_users_id_fk" FOREIGN KEY ("updated_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_agent_provider_events" ADD CONSTRAINT "cloud_agent_provider_events_session_id_cloud_agent_provider_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."cloud_agent_provider_sessions"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_agent_provider_sessions" ADD CONSTRAINT "cloud_agent_provider_sessions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_agent_questions" ADD CONSTRAINT "cloud_agent_questions_run_id_cloud_agent_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."cloud_agent_runs"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_agent_questions" ADD CONSTRAINT "cloud_agent_questions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_agent_questions" ADD CONSTRAINT "cloud_agent_questions_answered_by_user_id_users_id_fk" FOREIGN KEY ("answered_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_agent_secrets" ADD CONSTRAINT "cloud_agent_secrets_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_agent_secrets" ADD CONSTRAINT "cloud_agent_secrets_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_agent_secrets" ADD CONSTRAINT "cloud_agent_secrets_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_agent_secrets" ADD CONSTRAINT "cloud_agent_secrets_updated_by_user_id_users_id_fk" FOREIGN KEY ("updated_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_agent_trigger_events" ADD CONSTRAINT "cloud_agent_trigger_events_trigger_id_cloud_agent_triggers_id_fk" FOREIGN KEY ("trigger_id") REFERENCES "public"."cloud_agent_triggers"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_agent_trigger_events" ADD CONSTRAINT "cloud_agent_trigger_events_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_agent_triggers" ADD CONSTRAINT "cloud_agent_triggers_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_agent_triggers" ADD CONSTRAINT "cloud_agent_triggers_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_agent_triggers" ADD CONSTRAINT "cloud_agent_triggers_agent_id_cloud_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."cloud_agents"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_agent_triggers" ADD CONSTRAINT "cloud_agent_triggers_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_agent_webhook_events" ADD CONSTRAINT "cloud_agent_webhook_events_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_agent_workers" ADD CONSTRAINT "cloud_agent_workers_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_agent_workers" ADD CONSTRAINT "cloud_agent_workers_agent_id_cloud_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."cloud_agents"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_agent_workers" ADD CONSTRAINT "cloud_agent_workers_installation_id_local_installations_id_fk" FOREIGN KEY ("installation_id") REFERENCES "public"."local_installations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_catalog_entries" ADD CONSTRAINT "cloud_catalog_entries_publisher_organization_id_organizations_id_fk" FOREIGN KEY ("publisher_organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_catalog_entries" ADD CONSTRAINT "cloud_catalog_entries_library_item_id_library_items_id_fk" FOREIGN KEY ("library_item_id") REFERENCES "public"."library_items"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_catalog_entries" ADD CONSTRAINT "cloud_catalog_entries_library_version_id_library_versions_id_fk" FOREIGN KEY ("library_version_id") REFERENCES "public"."library_versions"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_catalog_entries" ADD CONSTRAINT "cloud_catalog_entries_curated_by_user_id_users_id_fk" FOREIGN KEY ("curated_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_catalog_installs" ADD CONSTRAINT "cloud_catalog_installs_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_catalog_installs" ADD CONSTRAINT "cloud_catalog_installs_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_catalog_installs" ADD CONSTRAINT "cloud_catalog_installs_entry_id_cloud_catalog_entries_id_fk" FOREIGN KEY ("entry_id") REFERENCES "public"."cloud_catalog_entries"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_catalog_installs" ADD CONSTRAINT "cloud_catalog_installs_pack_id_cloud_catalog_packs_id_fk" FOREIGN KEY ("pack_id") REFERENCES "public"."cloud_catalog_packs"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_catalog_installs" ADD CONSTRAINT "cloud_catalog_installs_publisher_organization_id_organizations_id_fk" FOREIGN KEY ("publisher_organization_id") REFERENCES "public"."organizations"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_catalog_installs" ADD CONSTRAINT "cloud_catalog_installs_installed_by_user_id_users_id_fk" FOREIGN KEY ("installed_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_catalog_packs" ADD CONSTRAINT "cloud_catalog_packs_publisher_organization_id_organizations_id_fk" FOREIGN KEY ("publisher_organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_catalog_packs" ADD CONSTRAINT "cloud_catalog_packs_curated_by_user_id_users_id_fk" FOREIGN KEY ("curated_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_credit_ledger" ADD CONSTRAINT "cloud_credit_ledger_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_credit_ledger" ADD CONSTRAINT "cloud_credit_ledger_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "cloud_agent_memory_stores_active_unique" ON "cloud_agent_memory_stores" USING btree ("agent_id","scope",coalesce("user_id", '00000000-0000-0000-0000-000000000000'::uuid),"credential_id") WHERE "cloud_agent_memory_stores"."archived_at" IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "cloud_agent_org_settings_webhook_token_unique" ON "cloud_agent_org_settings" USING btree ("webhook_token");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "cloud_agent_provider_events_source_unique" ON "cloud_agent_provider_events" USING btree ("session_id","source_event_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cloud_agent_provider_events_sequence_idx" ON "cloud_agent_provider_events" USING btree ("session_id","sequence");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "cloud_agent_provider_sessions_token_unique" ON "cloud_agent_provider_sessions" USING btree ("callback_token_hash");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "cloud_agent_questions_run_event_unique" ON "cloud_agent_questions" USING btree ("run_id","provider_event_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cloud_agent_questions_run_status_idx" ON "cloud_agent_questions" USING btree ("run_id","status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cloud_agent_questions_status_expires_idx" ON "cloud_agent_questions" USING btree ("status","expires_at");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "cloud_agent_secrets_scope_name_unique" ON "cloud_agent_secrets" USING btree ("organization_id",coalesce("project_id", '00000000-0000-0000-0000-000000000000'::uuid),"name");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "cloud_agent_trigger_events_dedupe_unique" ON "cloud_agent_trigger_events" USING btree ("trigger_id","dedupe_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cloud_agent_trigger_events_pending_idx" ON "cloud_agent_trigger_events" USING btree ("status","received_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cloud_agent_triggers_org_source_idx" ON "cloud_agent_triggers" USING btree ("organization_id","source","enabled");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cloud_agent_triggers_project_idx" ON "cloud_agent_triggers" USING btree ("project_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cloud_agent_triggers_agent_idx" ON "cloud_agent_triggers" USING btree ("agent_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "cloud_agent_webhook_events_org_event_unique" ON "cloud_agent_webhook_events" USING btree ("organization_id","event_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cloud_agent_webhook_events_received_idx" ON "cloud_agent_webhook_events" USING btree ("received_at");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "cloud_agent_workers_agent_installation_unique" ON "cloud_agent_workers" USING btree ("agent_id","installation_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cloud_agent_workers_installation_idx" ON "cloud_agent_workers" USING btree ("installation_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "cloud_catalog_entries_slug_unique" ON "cloud_catalog_entries" USING btree ("slug");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cloud_catalog_entries_status_idx" ON "cloud_catalog_entries" USING btree ("status","sector");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cloud_catalog_installs_org_idx" ON "cloud_catalog_installs" USING btree ("organization_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "cloud_catalog_packs_slug_unique" ON "cloud_catalog_packs" USING btree ("slug");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "cloud_credit_ledger_idempotency_unique" ON "cloud_credit_ledger" USING btree ("organization_id","idempotency_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cloud_credit_ledger_org_status_idx" ON "cloud_credit_ledger" USING btree ("organization_id","status","created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cloud_credit_ledger_external_idx" ON "cloud_credit_ledger" USING btree ("external_ref");
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_agents" ADD CONSTRAINT "cloud_agents_manifest_approved_by_user_id_users_id_fk" FOREIGN KEY ("manifest_approved_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "cloud_agents" ADD CONSTRAINT "cloud_agents_placement_installation_id_local_installations_id_fk" FOREIGN KEY ("placement_installation_id") REFERENCES "public"."local_installations"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "cloud_agent_runs_thread_active_unique" ON "cloud_agent_runs" USING btree ("organization_id","thread_key") WHERE "cloud_agent_runs"."thread_key" IS NOT NULL AND "cloud_agent_runs"."status" IN ('starting', 'running', 'waiting_approval', 'waiting_input');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cloud_agent_runs_trigger_idx" ON "cloud_agent_runs" USING btree ("trigger_id","started_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cloud_agent_runs_session_idx" ON "cloud_agent_runs" USING btree ("provider_session_id");
