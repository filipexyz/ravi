CREATE TABLE installation_gateway_state (
  local_installation_id uuid PRIMARY KEY REFERENCES local_installations(id) ON DELETE CASCADE,
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  generation bigint NOT NULL DEFAULT 0 CHECK (generation >= 0 AND generation <= 9007199254740991),
  control_id text CHECK (control_id IS NULL OR length(control_id) BETWEEN 1 AND 200),
  active boolean NOT NULL DEFAULT false,
  last_poll_at timestamp with time zone,
  CHECK (NOT active OR control_id IS NOT NULL)
);
--> statement-breakpoint
CREATE TABLE installation_gateway_calls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  local_installation_id uuid NOT NULL REFERENCES local_installations(id) ON DELETE CASCADE,
  generation bigint NOT NULL CHECK (generation >= 1),
  control_id text NOT NULL,
  member_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  method text NOT NULL CHECK (method = 'POST'),
  path text NOT NULL CHECK (path LIKE '/api/v1/%' AND length(path) <= 4096 AND position('?' in path) = 0),
  body text CHECK (body IS NULL OR octet_length(body) <= 65536),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'delivered', 'answered', 'expired', 'unknown')),
  answer_status integer,
  answer_body text,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  delivered_at timestamp with time zone,
  answered_at timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX installation_gateway_calls_queue ON installation_gateway_calls (local_installation_id, status, created_at);
