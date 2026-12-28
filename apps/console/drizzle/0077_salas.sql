-- Salas, first module cut (`.ravi/specs/console/salas`): a member's own agent profiles, room requests and the
-- idempotency record of their writes. Hand-written, like 0072 to 0076: the drizzle snapshots stop at 0071. Three new
-- tables and their indexes only; no existing table is read, locked or changed, and no row is written. The statements
-- are IF NOT EXISTS, so the file can run again on a database that already has it.
CREATE TABLE IF NOT EXISTS "salas_agent_profiles" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organization_id" uuid NOT NULL,
  "project_id" uuid NOT NULL,
  "owner_user_id" uuid NOT NULL,
  "name" text NOT NULL,
  "voice" text NOT NULL,
  "persona" text DEFAULT '' NOT NULL,
  "version" integer DEFAULT 1 NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "salas_agent_profiles_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action,
  CONSTRAINT "salas_agent_profiles_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action,
  CONSTRAINT "salas_agent_profiles_owner_user_id_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action,
  CONSTRAINT "salas_agent_profiles_version_check" CHECK ("salas_agent_profiles"."version" >= 1)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "salas_agent_profiles_owner_idx" ON "salas_agent_profiles" USING btree ("project_id","owner_user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "salas_agent_profiles_organization_id_idx" ON "salas_agent_profiles" USING btree ("organization_id");
--> statement-breakpoint
-- A request is a record: `requested` is the only status this cut writes, and the check says so.
CREATE TABLE IF NOT EXISTS "salas_room_requests" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organization_id" uuid NOT NULL,
  "project_id" uuid NOT NULL,
  "requested_by_user_id" uuid NOT NULL,
  "title" text NOT NULL,
  "status" text DEFAULT 'requested' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "salas_room_requests_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action,
  CONSTRAINT "salas_room_requests_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action,
  CONSTRAINT "salas_room_requests_requested_by_user_id_users_id_fk" FOREIGN KEY ("requested_by_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action,
  CONSTRAINT "salas_room_requests_status_check" CHECK ("salas_room_requests"."status" IN ('requested'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "salas_room_requests_requester_idx" ON "salas_room_requests" USING btree ("project_id","requested_by_user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "salas_room_requests_organization_id_idx" ON "salas_room_requests" USING btree ("organization_id");
--> statement-breakpoint
-- One row per accepted write. Ids and versions only: never a name, voice, persona or title.
CREATE TABLE IF NOT EXISTS "salas_operations" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organization_id" uuid NOT NULL,
  "project_id" uuid NOT NULL,
  "user_id" uuid NOT NULL,
  "operation" text NOT NULL,
  "idempotency_key" text NOT NULL,
  "request_hash" text NOT NULL,
  "target_id" uuid NOT NULL,
  "result_version" integer,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "salas_operations_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action,
  CONSTRAINT "salas_operations_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action,
  CONSTRAINT "salas_operations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "salas_operations_scope_key_unique" ON "salas_operations" USING btree ("project_id","user_id","operation","idempotency_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "salas_operations_organization_id_idx" ON "salas_operations" USING btree ("organization_id");
