-- One row per interactive OIDC sign-in. Every credential issued from that sign-in (browser session, CLI device
-- authorization and the CLI session it becomes, Pages claim code and the Pages session it becomes) carries the row id
-- and is accepted only while the row is not revoked and was confirmed by an IdP refresh within the last 300 seconds
-- (`console/auth/single-tenant-oidc`). The IdP refresh token is stored sealed (AES-256-GCM, key derived from
-- RAVI_AUTH_SECRET, row id as additional data) and never leaves the server. `renewal_claim_id`/`renewal_claimed_until` mark the one
-- process asking the IdP for this row, so the IdP call never runs while a row lock or a database connection is held.
CREATE TABLE IF NOT EXISTS "oidc_login_lineages" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  "organization_id" uuid NOT NULL REFERENCES "organizations" ("id") ON DELETE CASCADE,
  "user_id" uuid NOT NULL REFERENCES "users" ("id") ON DELETE CASCADE,
  "auth_identity_id" uuid NOT NULL REFERENCES "auth_identities" ("id") ON DELETE CASCADE,
  "refresh_token_sealed" text NOT NULL,
  "verified_until" timestamp with time zone NOT NULL,
  "version" integer DEFAULT 0 NOT NULL,
  "revoked_at" timestamp with time zone,
  "revoked_reason" text,
  "renewal_claim_id" uuid,
  "renewal_claimed_until" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "oidc_login_lineages_member_idx"
  ON "oidc_login_lineages" ("organization_id", "user_id") WHERE "revoked_at" IS NULL;
--> statement-breakpoint
ALTER TABLE "console_browser_sessions" ADD COLUMN IF NOT EXISTS "lineage_id" uuid
  REFERENCES "oidc_login_lineages" ("id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "cli_device_authorizations" ADD COLUMN IF NOT EXISTS "lineage_id" uuid
  REFERENCES "oidc_login_lineages" ("id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "cli_sessions" ADD COLUMN IF NOT EXISTS "lineage_id" uuid
  REFERENCES "oidc_login_lineages" ("id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "pages_claim_codes" ADD COLUMN IF NOT EXISTS "lineage_id" uuid
  REFERENCES "oidc_login_lineages" ("id") ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "pages_sessions" ADD COLUMN IF NOT EXISTS "lineage_id" uuid
  REFERENCES "oidc_login_lineages" ("id") ON DELETE CASCADE;
