CREATE TABLE organization_teams (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
  UNIQUE (organization_id, id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX organization_teams_name ON organization_teams (organization_id, lower(btrim(name)));
--> statement-breakpoint
CREATE TABLE organization_team_members (
  organization_id uuid NOT NULL,
  team_id uuid NOT NULL,
  user_id uuid NOT NULL,
  PRIMARY KEY (team_id, user_id),
  FOREIGN KEY (organization_id, team_id) REFERENCES organization_teams(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, user_id) REFERENCES organization_memberships(organization_id, user_id) ON DELETE CASCADE
);
--> statement-breakpoint
CREATE UNIQUE INDEX projects_org_id_unique ON projects (organization_id, id);
--> statement-breakpoint
CREATE TABLE project_teams (
  organization_id uuid NOT NULL,
  project_id uuid NOT NULL,
  team_id uuid NOT NULL,
  PRIMARY KEY (project_id, team_id),
  FOREIGN KEY (organization_id, team_id) REFERENCES organization_teams(organization_id, id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id, project_id) REFERENCES projects(organization_id, id) ON DELETE CASCADE
);
