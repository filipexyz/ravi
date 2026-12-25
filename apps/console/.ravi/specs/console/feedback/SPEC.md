# Console Feedback

## Intent

Ravi Console needs a first-class feedback surface for product and operational feedback that can be submitted by humans, agents, and local CLI workflows, then reviewed later with consistent structure.

Feedback is not audit replacement. Audit remains the immutable technical event stream. Feedback is a product signal stream built on top of an append-only event contract.

## Scope

This spec owns:

- the Console feedback overview;
- the Console API for submitting and listing feedback;
- the CLI bridge exposed as `ravi feedback`;
- the payload shape used by agents and local operators;
- the current storage strategy for later analysis.

Out of scope for the first version:

- assignment/workflow routing;
- comments or threaded discussion;
- public customer portals;
- automated classification beyond storing structured fields;
- defect status tracking. Global bug reports with a status lifecycle live in
  `console/bug-reports` (`/bugs`, `/api/cli/bugs`) and MUST NOT be stored as
  feedback audit rows.

## Storage

The first implementation stores feedback as audit ledger records:

- `audit_events.action = "feedback.submitted"`
- `audit_events.target_type = "feedback"`
- `audit_events.target_id = <feedback id>`
- `audit_events.metadata_json.schemaVersion = 1`

This keeps the first version migration-free and append-only. A dedicated `feedback_items` table can be introduced later when filtering, assignment, or analytics require indexed first-class fields.

## Feedback Payload

Every feedback submission MUST normalize to:

```ts
type FeedbackKind =
  | "bug"
  | "idea"
  | "ux"
  | "docs"
  | "performance"
  | "security"
  | "other";

type FeedbackSeverity = "low" | "medium" | "high" | "critical";

type FeedbackSubmission = {
  kind: FeedbackKind;
  severity: FeedbackSeverity;
  title?: string | null;
  message: string;
  surface?: string | null;
  projectRef?: string | null;
  url?: string | null;
  tags?: string[];
  source?: "console" | "cli" | "agent";
  metadata?: Record<string, unknown>;
};
```

Rules:

- `message` is required and must be human-readable.
- `kind` defaults to `other`.
- `severity` defaults to `medium`.
- `source` defaults to the submitting surface.
- `tags` are normalized as compact slugs and capped.
- `projectRef`, when present, MUST resolve to a project visible to the actor.
- free-form `metadata` is allowed but MUST stay small and JSON-object shaped.

## Console Surface

The organization-level Feedback area MUST show:

- a compact submission form;
- recent feedback, newest first;
- kind, severity, source, actor, project, surface, URL, tags, and created time;
- message/title as the primary scan target.

It MUST NOT expose raw audit metadata as the default UI.

Project-scoped filtering can be added after the org-level read path is stable.

## CLI Surface

The local command is:

```bash
ravi feedback send "message" \
  --kind bug \
  --severity high \
  --surface console/pages \
  --project acme \
  --url https://console.ravi.bot/org/feedback \
  --tag pages,ux
```

The command MUST:

- use existing Ravi Console cloud auth;
- submit to the Console CLI API;
- keep policy and authorization on the Console side;
- support `--json`;
- produce a structured return shape for agents.

`ravi feedback` is the domain command group. `send` is the explicit verb.

## Authorization

Feedback read/write is guarded by `console.feedback`.

Default roles:

- owner
- admin
- developer
- viewer

Rationale: every Console actor should be able to report product signals, but visibility still follows organization/project access boundaries.

## Analysis

The normalized event stream is designed for later analysis by:

- kind and severity;
- project;
- surface;
- tags;
- source;
- actor;
- time window.

Future analysis should read the structured view/model, not scrape arbitrary messages.
