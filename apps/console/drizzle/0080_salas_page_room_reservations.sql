-- One execution per Salas request opened from a Page, reserved before the media process starts and never reused.
-- The room host reports transitions; terminal rows stay. Active rows count against the host's capacity.
CREATE TABLE IF NOT EXISTS "salas_page_room_reservations" (
  "request_id" uuid PRIMARY KEY REFERENCES "salas_room_requests" ("id") ON DELETE CASCADE,
  "run_id" uuid NOT NULL UNIQUE,
  "organization_id" uuid NOT NULL,
  "project_id" uuid NOT NULL,
  "page_site_id" uuid NOT NULL,
  "host" text NOT NULL,
  "status" text DEFAULT 'starting' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "ended_at" timestamp with time zone,
  CONSTRAINT "salas_page_room_reservations_status_check"
    CHECK ("status" IN ('starting', 'live', 'uncertain', 'ended', 'failed'))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "salas_page_room_reservations_active_idx"
  ON "salas_page_room_reservations" ("host") WHERE "status" IN ('starting', 'live', 'uncertain');
