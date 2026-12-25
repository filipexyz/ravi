-- MCP 2026-07-28 for the Console MCP server (`.ravi/specs/console/mcp-bridges`).
-- Hand-written: the drizzle snapshots stop at 0071, so `drizzle-kit generate` repeats 0072 to 0074 in what it writes and its
-- output must be trimmed by hand until a snapshot is committed. The file can run again on a database that already has it
-- (the journal `when` is re-stamped, or the migrator's record is lost): the schema statements are IF NOT EXISTS, and the
-- capability-class backfill at the end is one-shot per bridge (see there). The new `mcp_bridge_event_type` values are not
-- used anywhere in this file: a value added inside a transaction cannot be used before that transaction commits.
-- The migrator runs it in one transaction with locks on mcp_oauth_clients, mcp_bridges and mcp_bridge_events held to the
-- commit. A bounded wait makes a build that meets a long reader fail (and be retried) instead of stalling every MCP request
-- behind its queued lock. `SET LOCAL` would last to the end of the migrator's transaction, so the file's last statement sets
-- the session's value back for any migration applied after it in the same run; outside a transaction both only warn.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint

-- One row per consumed rmc2 confirmation token. The insert on `jti` is the single-use check.
CREATE TABLE IF NOT EXISTS "mcp_confirmations" (
  "jti" uuid PRIMARY KEY NOT NULL,
  "organization_id" uuid NOT NULL,
  "bridge_id" uuid NOT NULL,
  "subject_user_id" uuid NOT NULL,
  "oauth_client_id" uuid,
  "operation_id" text NOT NULL,
  "stage" text NOT NULL,
  "outcome" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  CONSTRAINT "mcp_confirmations_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action,
  CONSTRAINT "mcp_confirmations_bridge_id_mcp_bridges_id_fk" FOREIGN KEY ("bridge_id") REFERENCES "public"."mcp_bridges"("id") ON DELETE cascade ON UPDATE no action,
  CONSTRAINT "mcp_confirmations_subject_user_id_users_id_fk" FOREIGN KEY ("subject_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action,
  CONSTRAINT "mcp_confirmations_oauth_client_id_mcp_oauth_clients_id_fk" FOREIGN KEY ("oauth_client_id") REFERENCES "public"."mcp_oauth_clients"("id") ON DELETE set null ON UPDATE no action,
  CONSTRAINT "mcp_confirmations_stage_check" CHECK ("stage" IN ('confirm', 'upload', 'secret')),
  CONSTRAINT "mcp_confirmations_outcome_check" CHECK ("outcome" IN ('used', 'declined'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mcp_confirmations_expires_idx" ON "mcp_confirmations" USING btree ("expires_at");
--> statement-breakpoint
-- The Console's projection of a 2026-07-28 task. The task id itself is never stored, only its sha256.
CREATE TABLE IF NOT EXISTS "mcp_tasks" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "task_id_hash" text NOT NULL,
  "organization_id" uuid NOT NULL,
  "bridge_id" uuid NOT NULL,
  "oauth_client_id" uuid NOT NULL,
  "subject_user_id" uuid NOT NULL,
  "operation_id" text NOT NULL,
  "input_hash" text NOT NULL,
  "kind" text NOT NULL,
  "ref_id" text,
  "status" text DEFAULT 'working' NOT NULL,
  "status_message" text,
  "result_json" jsonb,
  "error_json" jsonb,
  "cancel_requested_at" timestamp with time zone,
  "lease_expires_at" timestamp with time zone,
  "poll_interval_ms" integer NOT NULL,
  "ttl_ms" integer NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "last_updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  CONSTRAINT "mcp_tasks_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action,
  CONSTRAINT "mcp_tasks_bridge_id_mcp_bridges_id_fk" FOREIGN KEY ("bridge_id") REFERENCES "public"."mcp_bridges"("id") ON DELETE cascade ON UPDATE no action,
  CONSTRAINT "mcp_tasks_oauth_client_id_mcp_oauth_clients_id_fk" FOREIGN KEY ("oauth_client_id") REFERENCES "public"."mcp_oauth_clients"("id") ON DELETE cascade ON UPDATE no action,
  CONSTRAINT "mcp_tasks_subject_user_id_users_id_fk" FOREIGN KEY ("subject_user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action,
  CONSTRAINT "mcp_tasks_kind_check" CHECK ("kind" IN ('cloud_run', 'background')),
  CONSTRAINT "mcp_tasks_status_check" CHECK ("status" IN ('working', 'input_required', 'completed', 'failed', 'cancelled')),
  CONSTRAINT "mcp_tasks_poll_interval_check" CHECK ("poll_interval_ms" > 0),
  CONSTRAINT "mcp_tasks_ttl_check" CHECK ("ttl_ms" > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "mcp_tasks_task_id_hash_unique" ON "mcp_tasks" USING btree ("task_id_hash");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mcp_tasks_bridge_status_idx" ON "mcp_tasks" USING btree ("bridge_id","status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "mcp_tasks_expires_idx" ON "mcp_tasks" USING btree ("expires_at");
--> statement-breakpoint
-- When a background task's work claimed its irreversible step (a publish): a claimed row is never cancelled. Added on its
-- own, so a database that already has the table gets the column too.
ALTER TABLE "mcp_tasks" ADD COLUMN IF NOT EXISTS "commit_started_at" timestamp with time zone;
--> statement-breakpoint
-- MCP settings of an organization. An absent row means every setting at its default (skills on).
CREATE TABLE IF NOT EXISTS "mcp_org_settings" (
  "organization_id" uuid PRIMARY KEY NOT NULL,
  "skills_enabled" boolean DEFAULT true NOT NULL,
  "updated_by_user_id" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "mcp_org_settings_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action,
  CONSTRAINT "mcp_org_settings_updated_by_user_id_users_id_fk" FOREIGN KEY ("updated_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action
);
--> statement-breakpoint
-- Clients from a client metadata document (CIMD) are registered per bridge: the same URL client_id may appear on
-- several bridges, so client_id is unique per bridge only. Existing rows came from dynamic registration.
ALTER TABLE "mcp_oauth_clients" ADD COLUMN IF NOT EXISTS "registration_kind" text DEFAULT 'dcr' NOT NULL CONSTRAINT "mcp_oauth_clients_registration_kind_check" CHECK ("registration_kind" IN ('dcr', 'cimd'));
--> statement-breakpoint
ALTER TABLE "mcp_oauth_clients" ADD COLUMN IF NOT EXISTS "metadata_fetched_at" timestamp with time zone;
--> statement-breakpoint
-- Built before the global unique index goes, so client_id stays unique at every point of the migration.
CREATE UNIQUE INDEX IF NOT EXISTS "mcp_oauth_clients_bridge_client_unique" ON "mcp_oauth_clients" USING btree ("bridge_id","client_id");
--> statement-breakpoint
DROP INDEX IF EXISTS "mcp_oauth_clients_client_id_unique";
--> statement-breakpoint
-- The token endpoint and the cloud agents module still look a client up by client_id alone.
CREATE INDEX IF NOT EXISTS "mcp_oauth_clients_client_id_idx" ON "mcp_oauth_clients" USING btree ("client_id");
--> statement-breakpoint
ALTER TABLE "mcp_bridge_events" ADD COLUMN IF NOT EXISTS "protocol_version" text;
--> statement-breakpoint
ALTER TYPE "public"."mcp_bridge_event_type" ADD VALUE IF NOT EXISTS 'discover';
--> statement-breakpoint
ALTER TYPE "public"."mcp_bridge_event_type" ADD VALUE IF NOT EXISTS 'skills_list';
--> statement-breakpoint
ALTER TYPE "public"."mcp_bridge_event_type" ADD VALUE IF NOT EXISTS 'skills_get';
--> statement-breakpoint
ALTER TYPE "public"."mcp_bridge_event_type" ADD VALUE IF NOT EXISTS 'tasks_get';
--> statement-breakpoint
ALTER TYPE "public"."mcp_bridge_event_type" ADD VALUE IF NOT EXISTS 'tasks_update';
--> statement-breakpoint
ALTER TYPE "public"."mcp_bridge_event_type" ADD VALUE IF NOT EXISTS 'tasks_cancel';
--> statement-breakpoint
-- Capability classes become enforced on the Console endpoint. To keep today's behaviour for bridges in use, `write` is
-- added to each active bridge whose stored classes lack it and that recorded a successful (`ok`) `tools_call` event of a
-- Console write tool (its MCP tool name or its dotted operation id, the two forms the Worker accepts) in the last 90 days.
-- Every other bridge is enforced as stored. A missing, empty or malformed value reads as ["read"], so it becomes
-- ["read","write"]. One-shot per bridge: each bridge it changes gets an `mcp.bridge.classes_updated` audit event (actor
-- `system`, source `migration.0074`), and a bridge with any such event (this backfill's, or a person's "Allow changes"
-- switch) is never touched again. So a run after the first never gives `write` back to a bridge whose owner turned it off,
-- and a refused write call (`client_error`) never counts.
-- The list is the 28 MCP writes of `src/server/console/operations/operations-parity.fixture.json` at this migration
-- (`src/server/mcp/migration-0074.db.test.ts` checks it).
WITH "candidates" AS (
  SELECT b."id", b."organization_id", b."project_id", b."allowed_capability_classes_json" AS "before"
  FROM "mcp_bridges" AS b
  WHERE b."status" = 'active'
    AND NOT (
      jsonb_typeof(b."allowed_capability_classes_json") = 'array'
      AND b."allowed_capability_classes_json" ? 'write'
    )
    AND NOT EXISTS (
      SELECT 1
      FROM "audit_events" AS a
      WHERE a."action" = 'mcp.bridge.classes_updated'
        AND a."target_type" = 'mcp_bridge'
        AND a."target_id" = b."id"::text
    )
    AND EXISTS (
      SELECT 1
      FROM "mcp_bridge_events" AS e
      WHERE e."bridge_id" = b."id"
        AND e."event_type" = 'tools_call'
        AND e."status_class" = 'ok'
        AND e."occurred_at" >= now() - interval '90 days'
        AND e."tool_name" IN (
          'ravi_actions_cursor_launch', 'ravi.actions.cursor.launch',
          'ravi_actions_devin_start', 'ravi.actions.devin.start',
          'ravi_bases_charts_create', 'ravi.bases.charts.create',
          'ravi_bases_charts_update', 'ravi.bases.charts.update',
          'ravi_bases_create', 'ravi.bases.create',
          'ravi_bases_properties_create', 'ravi.bases.properties.create',
          'ravi_bases_properties_update', 'ravi.bases.properties.update',
          'ravi_bases_rows_agent__fill', 'ravi.bases.rows.agent_fill',
          'ravi_bases_views_create', 'ravi.bases.views.create',
          'ravi_bases_views_rows_archive', 'ravi.bases.views.rows.archive',
          'ravi_bases_views_rows_create', 'ravi.bases.views.rows.create',
          'ravi_bases_views_rows_update', 'ravi.bases.views.rows.update',
          'ravi_bases_views_update', 'ravi.bases.views.update',
          'ravi_bugs_comment', 'ravi.bugs.comment',
          'ravi_bugs_create', 'ravi.bugs.create',
          'ravi_channels_deliver', 'ravi.channels.deliver',
          'ravi_cloud__agents_approvals_decide', 'ravi.cloud_agents.approvals.decide',
          'ravi_cloud__agents_questions_answer', 'ravi.cloud_agents.questions.answer',
          'ravi_cloud__agents_runs_message', 'ravi.cloud_agents.runs.message',
          'ravi_cloud__agents_runs_start', 'ravi.cloud_agents.runs.start',
          'ravi_cloud__agents_runs_stop', 'ravi.cloud_agents.runs.stop',
          'ravi_feedback_submit', 'ravi.feedback.submit',
          'ravi_inbox_notify', 'ravi.inbox.notify',
          'ravi_library_propose', 'ravi.library.propose',
          'ravi_mail_send', 'ravi.mail.send',
          'ravi_pages_comments_mark__read', 'ravi.pages.comments.mark_read',
          'ravi_pages_comments_reply', 'ravi.pages.comments.reply',
          'ravi_pages_ship', 'ravi.pages.ship'
        )
    )
  FOR UPDATE OF b
),
"backfilled" AS (
  UPDATE "mcp_bridges" AS b
  SET
    "allowed_capability_classes_json" = CASE
      WHEN jsonb_typeof(c."before") = 'array' AND jsonb_array_length(c."before") > 0
        THEN c."before" || '["write"]'::jsonb
      ELSE '["read","write"]'::jsonb
    END,
    "updated_at" = now()
  FROM "candidates" AS c
  WHERE b."id" = c."id"
  RETURNING b."id", b."allowed_capability_classes_json" AS "after"
)
INSERT INTO "audit_events" (
  "organization_id", "project_id", "actor_type", "target_type", "target_id", "action", "before_json", "after_json", "metadata_json"
)
SELECT
  c."organization_id",
  c."project_id",
  'system',
  'mcp_bridge',
  c."id"::text,
  'mcp.bridge.classes_updated',
  jsonb_build_object('allowedCapabilityClasses', c."before"),
  jsonb_build_object('allowedCapabilityClasses', u."after"),
  '{"source":"migration.0074"}'::jsonb
FROM "candidates" AS c
JOIN "backfilled" AS u ON u."id" = c."id";
--> statement-breakpoint

-- Back to the session's lock timeout: the migrator applies every pending migration in one transaction, so without this a
-- migration applied after this one in the same run would inherit the 5 s bound.
SET LOCAL lock_timeout = DEFAULT;
