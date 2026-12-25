CREATE TABLE "authorization_policy_revisions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organization_id" uuid NOT NULL,
  "revision" integer NOT NULL,
  "status" text NOT NULL,
  "document" jsonb NOT NULL,
  "digest" text NOT NULL,
  "parent_revision" integer,
  "created_by_user_id" uuid,
  "published_by_user_id" uuid,
  "published_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "authorization_policy_revisions_org_revision_unique" UNIQUE("organization_id","revision"),
  CONSTRAINT "authorization_policy_revisions_status_check" CHECK ("status" IN ('draft', 'published')),
  CONSTRAINT "authorization_policy_revisions_revision_check" CHECK ("revision" > 0),
  CONSTRAINT "authorization_policy_revisions_published_check" CHECK (("status" = 'published') = ("published_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "authorization_policy_heads" (
  "organization_id" uuid PRIMARY KEY NOT NULL,
  "active_revision" integer,
  "mode" text DEFAULT 'off' NOT NULL,
  "version" integer DEFAULT 1 NOT NULL,
  "updated_by_user_id" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "authorization_policy_heads_mode_check" CHECK ("mode" IN ('off', 'shadow', 'enforce'))
);
--> statement-breakpoint
ALTER TABLE "authorization_policy_revisions" ADD CONSTRAINT "authorization_policy_revisions_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "authorization_policy_revisions" ADD CONSTRAINT "authorization_policy_revisions_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "authorization_policy_revisions" ADD CONSTRAINT "authorization_policy_revisions_published_by_user_id_users_id_fk" FOREIGN KEY ("published_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "authorization_policy_heads" ADD CONSTRAINT "authorization_policy_heads_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "authorization_policy_heads" ADD CONSTRAINT "authorization_policy_heads_updated_by_user_id_users_id_fk" FOREIGN KEY ("updated_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "authorization_policy_heads" ADD CONSTRAINT "authorization_policy_heads_active_revision_fk" FOREIGN KEY ("organization_id","active_revision") REFERENCES "public"."authorization_policy_revisions"("organization_id","revision") ON DELETE no action ON UPDATE no action;
