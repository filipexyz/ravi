-- Roles become rows (decision of 27/11): every organization keeps its roles in `organization_roles`; memberships and
-- invites point at a row. The five organization roles and three project roles of the old catalog are seeded in every
-- organization with exactly the actions they had, so nobody gains or loses access. The fixed enums and the policy
-- store of #174 go away.

-- First, before anything changes: the policy store of #174 never had a screen and never decided anything, but if
-- any organization saved a revision through its API, dropping its tables would lose that work, and its per-person
-- assignments have no faithful equivalent in rows. Stop the migration then, so the deploy fails loudly and the data
-- stays for a manual conversion. The lock is taken first and held until the migration commits, so the old Console
-- cannot save a draft between the count and the drop (the whole migration is one transaction).
LOCK TABLE "authorization_policy_revisions", "authorization_policy_heads" IN ACCESS EXCLUSIVE MODE;
--> statement-breakpoint
DO $$
DECLARE
  saved integer;
BEGIN
  SELECT count(*) INTO saved FROM "authorization_policy_revisions";
  IF saved > 0 THEN
    RAISE EXCEPTION 'migration 0074: % policy revision(s) exist in authorization_policy_revisions; convert them to organization_roles by hand before dropping the policy store', saved;
  END IF;
END
$$;
--> statement-breakpoint
CREATE TABLE "organization_roles" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organization_id" uuid NOT NULL,
  "scope" text NOT NULL,
  "key" text NOT NULL,
  "label" text NOT NULL,
  "description" text DEFAULT '' NOT NULL,
  "actions" text[] DEFAULT '{}'::text[] NOT NULL,
  "system" boolean DEFAULT false NOT NULL,
  "version" integer DEFAULT 1 NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "organization_roles_scope_check" CHECK ("scope" IN ('organization', 'project')),
  CONSTRAINT "organization_roles_key_check" CHECK ("key" ~ '^[a-z0-9][a-z0-9_-]{0,39}$'),
  CONSTRAINT "organization_roles_org_scope_key_unique" UNIQUE("organization_id", "scope", "key"),
  CONSTRAINT "organization_roles_org_id_scope_unique" UNIQUE("organization_id", "id", "scope")
);
--> statement-breakpoint
ALTER TABLE "organization_roles" ADD CONSTRAINT "organization_roles_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
-- The default roles of one organization, with the actions of the catalog as of this migration. Called for every
-- existing organization below and by a trigger for every new one, so no creation path can miss it.
CREATE FUNCTION "seed_default_organization_roles"("org" uuid) RETURNS void LANGUAGE sql AS $$
  INSERT INTO "organization_roles" ("organization_id", "scope", "key", "label", "actions", "system") VALUES
  ("org", 'organization', 'owner', 'Owner', ARRAY[
    'organization.settings.manage','organization.members.manage','organization.owners.manage','organization.invites.manage',
    'organization.installations.manage','organization.connectors.manage','organization.channels.manage',
    'organization.calendar_policy.manage','organization.meeting_policy.manage','organization.knowledge.review',
    'organization.library.publish','organization.library_scripts.publish','organization.library.propose',
    'organization.projects.create','organization.pages_sites.create','organization.pages.publish',
    'organization.cloud_agents.write','organization.cloud_agents.manage','organization.runtime_traces.write',
    'organization.mail.read','organization.mail.write','organization.domains.read','organization.domains.manage',
    'organization.watches.write','organization.vault.read','organization.vault.report','organization.github.manage',
    'project.read','project.write','project.admin','base.manage',
    'console.projects.access','console.artifacts.access','console.knowledge.access','console.library.access',
    'console.pages.access','console.pages.custom_domains.access','console.pages.chat.access','console.domains.access',
    'console.mail.access','console.meetings.access','console.channels.access','console.runtime_runs.access',
    'console.github.access','console.connectors.access','console.vault.access','console.audit.access',
    'console.feedback.access','console.bugs.access','console.bases.access','console.billing.access',
    'console.settings.access','console.event_plane.access','console.cloud_agents.access',
    'console.managed_runtime.access','console.internal_control.access'
  ]::text[], true),
  ("org", 'organization', 'admin', 'Admin', ARRAY[
    'organization.settings.manage','organization.members.manage','organization.invites.manage',
    'organization.installations.manage','organization.connectors.manage','organization.channels.manage',
    'organization.calendar_policy.manage','organization.meeting_policy.manage','organization.knowledge.review',
    'organization.library.publish','organization.library_scripts.publish','organization.library.propose',
    'organization.projects.create','organization.pages_sites.create','organization.pages.publish',
    'organization.cloud_agents.write','organization.cloud_agents.manage','organization.runtime_traces.write',
    'organization.mail.read','organization.mail.write','organization.domains.read','organization.domains.manage',
    'organization.watches.write','organization.vault.read','organization.vault.report','organization.github.manage',
    'project.read','project.write','project.admin','base.manage',
    'console.projects.access','console.artifacts.access','console.knowledge.access','console.library.access',
    'console.pages.access','console.pages.custom_domains.access','console.pages.chat.access','console.domains.access',
    'console.mail.access','console.meetings.access','console.channels.access','console.runtime_runs.access',
    'console.github.access','console.connectors.access','console.vault.access','console.audit.access',
    'console.feedback.access','console.bugs.access','console.bases.access','console.billing.access',
    'console.settings.access','console.event_plane.access','console.cloud_agents.access',
    'console.managed_runtime.access','console.internal_control.access'
  ]::text[], true),
  ("org", 'organization', 'developer', 'Developer', ARRAY[
    'organization.library.propose','organization.projects.create','organization.pages_sites.create',
    'organization.pages.publish','organization.cloud_agents.write','organization.runtime_traces.write',
    'organization.mail.read','organization.mail.write','organization.domains.read','organization.domains.manage',
    'organization.watches.write','organization.github.manage',
    'project.read','project.write','base.manage',
    'console.projects.access','console.artifacts.access','console.knowledge.access','console.library.access',
    'console.pages.access','console.pages.custom_domains.access','console.pages.chat.access','console.domains.access',
    'console.mail.access','console.meetings.access','console.runtime_runs.access','console.github.access',
    'console.connectors.access','console.audit.access','console.feedback.access','console.bugs.access',
    'console.bases.access','console.cloud_agents.access','console.managed_runtime.access'
  ]::text[], true),
  ("org", 'organization', 'viewer', 'Viewer', ARRAY[
    'organization.mail.read','organization.domains.read',
    'console.projects.access','console.artifacts.access','console.knowledge.access','console.library.access',
    'console.pages.access','console.pages.custom_domains.access','console.pages.chat.access','console.domains.access',
    'console.mail.access','console.runtime_runs.access','console.github.access','console.connectors.access',
    'console.audit.access','console.feedback.access','console.bugs.access','console.bases.access',
    'console.cloud_agents.access'
  ]::text[], true),
  ("org", 'organization', 'billing', 'Billing', ARRAY['console.billing.access']::text[], true),
  ("org", 'project', 'project_admin', 'Project admin', ARRAY['project.read','project.write','project.admin','base.manage']::text[], true),
  ("org", 'project', 'developer', 'Developer', ARRAY['project.read','project.write','base.manage']::text[], true),
  ("org", 'project', 'viewer', 'Viewer', ARRAY['project.read']::text[], true)
$$;
--> statement-breakpoint
SELECT "seed_default_organization_roles"("id") FROM "organizations";
--> statement-breakpoint
CREATE FUNCTION "organizations_seed_default_roles"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM "seed_default_organization_roles"(NEW."id");
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER "organizations_seed_default_roles" AFTER INSERT ON "organizations" FOR EACH ROW EXECUTE FUNCTION "organizations_seed_default_roles"();
--> statement-breakpoint
-- Organization memberships: role -> role_id, same organization, organization scope (composite foreign key).
ALTER TABLE "organization_memberships" ADD COLUMN "role_id" uuid;
--> statement-breakpoint
ALTER TABLE "organization_memberships" ADD COLUMN "role_scope" text DEFAULT 'organization' NOT NULL;
--> statement-breakpoint
UPDATE "organization_memberships" AS m SET "role_id" = r."id"
FROM "organization_roles" AS r
WHERE r."organization_id" = m."organization_id" AND r."scope" = 'organization' AND r."key" = m."role"::text;
--> statement-breakpoint
ALTER TABLE "organization_memberships" ALTER COLUMN "role_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "organization_memberships" ADD CONSTRAINT "organization_memberships_role_scope_check" CHECK ("role_scope" = 'organization');
--> statement-breakpoint
ALTER TABLE "organization_memberships" ADD CONSTRAINT "organization_memberships_role_fk" FOREIGN KEY ("organization_id","role_id","role_scope") REFERENCES "public"."organization_roles"("organization_id","id","scope") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "organization_memberships_role_id_idx" ON "organization_memberships" ("role_id");
--> statement-breakpoint
ALTER TABLE "organization_memberships" DROP COLUMN "role";
--> statement-breakpoint
-- Invites: same move.
ALTER TABLE "organization_invites" ADD COLUMN "role_id" uuid;
--> statement-breakpoint
ALTER TABLE "organization_invites" ADD COLUMN "role_scope" text DEFAULT 'organization' NOT NULL;
--> statement-breakpoint
UPDATE "organization_invites" AS i SET "role_id" = r."id"
FROM "organization_roles" AS r
WHERE r."organization_id" = i."organization_id" AND r."scope" = 'organization' AND r."key" = i."role"::text;
--> statement-breakpoint
ALTER TABLE "organization_invites" ALTER COLUMN "role_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "organization_invites" ADD CONSTRAINT "organization_invites_role_scope_check" CHECK ("role_scope" = 'organization');
--> statement-breakpoint
ALTER TABLE "organization_invites" ADD CONSTRAINT "organization_invites_role_fk" FOREIGN KEY ("organization_id","role_id","role_scope") REFERENCES "public"."organization_roles"("organization_id","id","scope") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "organization_invites" DROP COLUMN "role";
--> statement-breakpoint
-- Project memberships: role -> role_id. The table has no organization column, so a trigger checks that the role is a
-- project role of the project's own organization.
ALTER TABLE "project_memberships" ADD COLUMN "role_id" uuid;
--> statement-breakpoint
UPDATE "project_memberships" AS pm SET "role_id" = r."id"
FROM "projects" AS p, "organization_roles" AS r
WHERE p."id" = pm."project_id" AND r."organization_id" = p."organization_id" AND r."scope" = 'project' AND r."key" = pm."role"::text;
--> statement-breakpoint
ALTER TABLE "project_memberships" ALTER COLUMN "role_id" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "project_memberships" ADD CONSTRAINT "project_memberships_role_id_organization_roles_id_fk" FOREIGN KEY ("role_id") REFERENCES "public"."organization_roles"("id") ON DELETE restrict ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "project_memberships_role_id_idx" ON "project_memberships" ("role_id");
--> statement-breakpoint
CREATE FUNCTION "project_memberships_check_role"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM "organization_roles" r JOIN "projects" p ON p."organization_id" = r."organization_id"
    WHERE r."id" = NEW."role_id" AND r."scope" = 'project' AND p."id" = NEW."project_id"
  ) THEN
    RAISE EXCEPTION 'project membership role must be a project role of the project''s organization' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
--> statement-breakpoint
CREATE TRIGGER "project_memberships_check_role" BEFORE INSERT OR UPDATE OF "role_id", "project_id" ON "project_memberships" FOR EACH ROW EXECUTE FUNCTION "project_memberships_check_role"();
--> statement-breakpoint
-- A project that moves to another organization must not keep memberships whose roles belong to the old one (their
-- administrators would keep deciding access to it). Checked at commit, so the move can remap them in the same
-- transaction first.
CREATE FUNCTION "projects_check_membership_roles"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "project_memberships" pm JOIN "organization_roles" r ON r."id" = pm."role_id"
    WHERE pm."project_id" = NEW."id" AND r."organization_id" <> NEW."organization_id"
  ) THEN
    RAISE EXCEPTION 'project % keeps memberships with roles of another organization', NEW."id" USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "projects_check_membership_roles" AFTER UPDATE OF "organization_id" ON "projects" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "projects_check_membership_roles"();
--> statement-breakpoint
ALTER TABLE "project_memberships" DROP COLUMN "role";
--> statement-breakpoint
DROP TYPE "public"."organization_role";
--> statement-breakpoint
DROP TYPE "public"."project_role";
--> statement-breakpoint
-- The versioned policy store of #174 (documents, revisions, head with its `mode`) is replaced by the rows above.
DROP TABLE "authorization_policy_heads";
--> statement-breakpoint
DROP TABLE "authorization_policy_revisions";
