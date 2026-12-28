-- Ravi actions (`ravi.*`, catalog.ts) and the per-installation authority document (spec console/authority).
--
-- 1. The default roles gain the Ravi actions: owner and admin all of them, developer the working set. Existing
--    organizations get them below; new ones through the seed function, redefined here with the same lists.
-- 2. `authority_documents` keeps, per installation, the last authority document the Console built (who may act there,
--    with which Ravi actions), its version and the last signed copy. The document is rebuilt from the database on every
--    read; `version` only moves when its content changes.
UPDATE "organization_roles"
SET "actions" = "actions" || ARRAY(
      SELECT "action" FROM unnest(ARRAY['ravi.exec','ravi.sessions.manage','ravi.automation.manage','ravi.agents.manage','ravi.channels.manage','ravi.apps.use','ravi.apps.manage','ravi.admin']::text[]) AS "action"
      WHERE "action" <> ALL ("organization_roles"."actions")
    ),
    "version" = "version" + 1,
    "updated_at" = now()
WHERE "system" AND "scope" = 'organization' AND "key" IN ('owner', 'admin');
--> statement-breakpoint
UPDATE "organization_roles"
SET "actions" = "actions" || ARRAY(
      SELECT "action" FROM unnest(ARRAY['ravi.exec','ravi.sessions.manage','ravi.automation.manage','ravi.apps.use']::text[]) AS "action"
      WHERE "action" <> ALL ("organization_roles"."actions")
    ),
    "version" = "version" + 1,
    "updated_at" = now()
WHERE "system" AND "scope" = 'organization' AND "key" = 'developer';
--> statement-breakpoint
-- The default roles of one organization, with the actions of the catalog as of this migration. Called for every
-- existing organization below and by a trigger for every new one, so no creation path can miss it.
CREATE OR REPLACE FUNCTION "seed_default_organization_roles"("org" uuid) RETURNS void LANGUAGE sql AS $$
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
    'console.managed_runtime.access','console.internal_control.access',
    'ravi.exec','ravi.sessions.manage','ravi.automation.manage','ravi.agents.manage','ravi.channels.manage',
    'ravi.apps.use','ravi.apps.manage','ravi.admin'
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
    'console.managed_runtime.access','console.internal_control.access',
    'ravi.exec','ravi.sessions.manage','ravi.automation.manage','ravi.agents.manage','ravi.channels.manage',
    'ravi.apps.use','ravi.apps.manage','ravi.admin'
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
    'console.bases.access','console.cloud_agents.access','console.managed_runtime.access',
    'ravi.exec','ravi.sessions.manage','ravi.automation.manage','ravi.apps.use'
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
CREATE SEQUENCE "authority_document_version_seq" AS bigint;
--> statement-breakpoint
CREATE TABLE "authority_documents" (
	"installation_id" uuid PRIMARY KEY NOT NULL,
	"organization_id" uuid NOT NULL,
	"version" bigint NOT NULL,
	"epoch" integer DEFAULT 1 NOT NULL,
	"content" jsonb NOT NULL,
	"content_hash" text NOT NULL,
	"signed_jws" text,
	"signed_version" bigint,
	"signed_kid" text,
	"signed_expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "authority_documents" ADD CONSTRAINT "authority_documents_installation_id_local_installations_id_fk" FOREIGN KEY ("installation_id") REFERENCES "public"."local_installations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "authority_documents" ADD CONSTRAINT "authority_documents_organization_id_organizations_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "authority_documents_org_idx" ON "authority_documents" USING btree ("organization_id");
