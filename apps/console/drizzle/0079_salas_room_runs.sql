-- No guessed site for earlier requests. A request without a proven site cannot be resolved.
ALTER TABLE "salas_room_requests" ADD COLUMN IF NOT EXISTS "page_site_id" uuid;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "salas_room_runs" (
  "request_id" uuid PRIMARY KEY REFERENCES "salas_room_requests" ("id") ON DELETE CASCADE,
  "room_id" uuid DEFAULT gen_random_uuid() NOT NULL UNIQUE,
  "installation_id" uuid NOT NULL,
  "binding_id" uuid NOT NULL,
  "room_name" text,
  "started_at" double precision,
  "observed_at" timestamp with time zone,
  "closed_at" timestamp with time zone
);
