-- Credential requests opened by an installation for one person (credential intake by link).
-- The Console keeps metadata, the request's public key and, once, the browser-encrypted envelope.
CREATE TABLE IF NOT EXISTS "credential_intakes" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "local_installation_id" uuid NOT NULL REFERENCES "local_installations"("id") ON DELETE CASCADE,
  "organization_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "requester_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "requester_agent_id" text,
  "recipient_user_id" uuid NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "request_id" text NOT NULL,
  "target" text NOT NULL,
  "label" text,
  "reason" text NOT NULL,
  "fields_json" jsonb NOT NULL,
  "public_key" text NOT NULL,
  "token_hash" text NOT NULL,
  "status" text DEFAULT 'open' NOT NULL,
  "envelope_json" jsonb,
  "submitted_by_user_id" uuid REFERENCES "users"("id") ON DELETE SET NULL,
  "submitted_at" timestamp with time zone,
  "consumed_at" timestamp with time zone,
  "completed_at" timestamp with time zone,
  "result_code" text,
  "expires_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "credential_intakes_token_hash_unique" ON "credential_intakes" USING btree ("token_hash");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "credential_intakes_installation_request_unique" ON "credential_intakes" USING btree ("local_installation_id","request_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "credential_intakes_recipient_idx" ON "credential_intakes" USING btree ("recipient_user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "credential_intakes_expires_at_idx" ON "credential_intakes" USING btree ("expires_at");
