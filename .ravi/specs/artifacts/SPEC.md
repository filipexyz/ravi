---
id: artifacts
title: "Artifacts"
kind: domain
domain: artifacts
capabilities:
  - async-generation
  - lifecycle-events
  - session-notification
  - ui-artifacts
tags:
  - artifacts
  - async
  - lineage
  - generative-ui
applies_to:
  - ravi artifacts
  - ravi image
  - generated files
  - long-running media jobs
  - .ravi/specs/artifacts/ui
owners:
  - dev
status: active
normative: true
---

# Artifacts

## Intent

Artifacts are the durable object layer for generated outputs.

An artifact is not only a file record. For long-running generation flows, an
artifact MUST be usable as the live handle that represents the output before the
file exists, while it is being produced, and after completion or failure.

## Invariants

- Artifact `kind` is a semantic classification, not the artifact storage
  primitive. It MUST NOT be required from the human CLI create flow.
- Generic artifact creation SHOULD work without an explicit `kind`; the system
  MAY store a conservative fallback kind such as `artifact` for compatibility.
- Callers MAY provide `kind` explicitly when they need semantic filtering,
  task-profile matching, or producer-specific classification.
- Content shape MUST be derived from the content itself. A single local file,
  local directory/package, URI-only reference, and structured output are content
  shapes, not mandatory artifact kinds.
- Local directory/package ingestion MUST copy package files into the artifact
  blob store and MUST reject symlinks, traversal paths, hidden path segments, and
  reserved `_ravi` segments.
- A relative `--path` on `artifacts create` and `artifacts update` MUST resolve
  against the caller working directory (the `x-ravi-cwd` sent by isolated and
  remote CLIs), never the daemon or gateway process cwd.
- Expected input failures (missing or unreadable `--path`, schema violations,
  unsafe or incomplete packages) MUST return `USAGE_ERROR` (exit 2, HTTP 400)
  with the offending field in `issues`. They MUST NOT surface as
  `UNHANDLED_ERROR` / HTTP 500 and MUST NOT echo absolute host paths.
- Publishability MUST be determined from version assets and manifests, not from
  `artifact.kind`.
- Artifact creation for long-running generation SHOULD happen before provider
  execution starts.
- Async generation MUST return an `artifact_id` immediately once the handle is
  created.
- Artifact status MUST represent lifecycle state. Allowed core states are:
  `pending`, `running`, `completed`, `failed`, and `archived`.
- Every meaningful lifecycle transition MUST append an artifact event.
- Artifact events MUST preserve ordering, timestamp, source, event type, status,
  human-readable message, and structured payload when available.
- Provider calls, file writes, blob ingestion, session notifications, and failures
  SHOULD be represented as artifact events.
- A completed artifact MUST point to the final file/blob location when the output
  is local.
- A failed artifact MUST keep the error reason in an event and MUST remain
  inspectable.
- Artifacts MUST preserve lineage back to the requesting session, agent, channel,
  account, and source message when that context exists.
- Reusable or inspectable UI objects MAY be artifacts. UI catalogs, component
  contracts, UI specs, selected patch streams, and debug renders are valid
  semantic artifact kinds when they need versioning, lineage, review, preview,
  rollback, replay, or audit.
- Runtime UI implementations MUST NOT treat every DOM node, transient patch, or
  hover/focus state as an artifact. Artifacts represent durable UI objects, not
  every surface-level render operation.
- Generated UI artifacts MUST preserve the same lineage guarantees as media or
  report artifacts: source session/agent/channel/message when available, source
  event or artifact when applicable, and producer metadata.
- A service that produces an artifact SHOULD be able to notify the owner session
  when the artifact reaches a terminal state.
- Generated media requested from a chat context SHOULD be delivered back to the
  origin chat automatically when the artifact completes.
- Synchronous generation MAY continue to exist, but it SHOULD still use the same
  artifact lifecycle internally.

## Versioning

- Artifacts MAY have immutable versions.
- A version MUST snapshot the artifact content locators that existed when the
  version was created, including local file/blob paths, MIME type, size, hash,
  URI, and structured manifest data when available.
- File/blob/URI/output updates SHOULD create a new version instead of mutating
  prior version rows.
- Metadata-only edits SHOULD NOT create a new version unless the caller
  explicitly requests a manual snapshot.
- Restoring an older version MUST NOT delete or overwrite version history; it
  MUST reapply the selected version to the current artifact and create a new
  version representing the restore.
- Version assets MUST use Ravi-relative asset paths and MUST NOT allow absolute
  paths or `..` traversal segments.

## UI Artifacts

Generative UI uses the artifact ledger as the durable object model for reviewed
and reusable UI work. The detailed contract lives in `artifacts/ui`.

Recommended UI artifact kinds:

- `ui.catalog`: allowed vocabulary of component ids, action ids, props schemas,
  slots, constraints, and generation guidance.
- `ui.component`: reusable component contract with semver, props schema,
  supported surfaces, fixtures, preview artifacts, and renderer references.
- `ui.spec`: concrete JSON UI tree that composes catalog components.
- `ui.render`: rendered preview/debug snapshot for a specific surface.
- `ui.patch-stream`: persisted stream of JSON Patch-style operations, only when
  replay, audit, approval, or debugging value justifies persistence.

UI artifact specs MUST NOT embed arbitrary HTML, CSS, JavaScript, class names,
Tailwind classes, or remote bundles as generated content. Surface renderers own
implementation details and MUST validate generated specs before rendering.

## Event Types

Recommended event names:

- `created`
- `queued`
- `started`
- `provider_requested`
- `provider_processing`
- `file_saved`
- `blob_ingested`
- `version_created`
- `version_restored`
- `completed`
- `failed`
- `notified`

Artifact lifecycle events MAY also be projected onto Ravi event topics for app
UIs, overlays, and agents. Canonical lifecycle topics are:

- `ravi.artifacts.created`
- `ravi.artifacts.running`
- `ravi.artifacts.completed`
- `ravi.artifacts.failed`
- `ravi.artifacts.archived`

Event payloads SHOULD include artifact id, kind, status, version when known,
source session/agent/channel/message metadata when available, and the artifact
event id or timestamp for correlation.

## CLI Surface

The default async shape is:

```bash
ravi image generate "..."
```

Expected immediate result:

```json
{
  "artifact_id": "art_...",
  "status": "pending",
  "hint": "No polling needed: this artifact emits lifecycle events and will be sent to the origin chat when completed. Use watch/events only for manual inspection or debugging.",
  "autoSend": true,
  "watch": "ravi artifacts watch art_..."
}
```

Artifact inspection SHOULD support:

```bash
ravi artifacts create --path ./output
ravi artifacts create --path ./output --kind report
ravi artifacts show art_...
ravi artifacts versions art_...
ravi artifacts version art_... --version 1
ravi artifacts snapshot art_... --label "before edit"
ravi artifacts restore art_... --version 1
ravi artifacts events art_...
ravi artifacts watch art_...
```

## Pages Publishing

The agent happy path for hosting HTML is `ravi pages ship` (skill `pages`).
Agents MUST NOT choreograph `pages create` + `pages publish` and MUST NOT treat
`artifacts publish` as the Pages happy path.

Ravi Pages content publishing uses the artifact package/release pipeline
internally. `ravi pages create/update/visibility/domains` manage the remote
site record only. `ravi pages publish` remains the advanced upload primitive
(directory/file or an existing local `art_*`). `ravi artifacts publish`
remains the generic primitive under the hood.

Canonical one-shot:

```bash
ravi pages ship --title "Demo" --route /demo --dir ./site --json
```

Advanced directory publish (existing host):

```bash
ravi pages publish <project-ref> <site-slug> ./site --route / --visibility public --entrypoint index.html
```

Advanced local artifact publish:

```bash
ravi pages publish <project-ref> <site-slug> <artifact-id> --route / --visibility public
```

Synchronous generation remains available only when explicitly requested:

```bash
ravi image generate "..." --sync
```

## Validation

- `ravi artifacts show <id> --json` MUST show status, file/blob references, and
  lineage.
- `ravi artifacts versions <id> --json` SHOULD show immutable version snapshots
  and their assets.
- `ravi artifacts events <id> --json` SHOULD show the ordered timeline for the
  artifact.
- Async image generation SHOULD return before provider completion and still
  produce a terminal artifact event later.

## Stale Workers

An async image artifact is `pending` until its background worker starts and `running` until the provider call ends.
When the worker process dies before it writes the final state (it never starts, it is killed, the machine restarts),
no other writer closes the artifact. The daemon therefore sweeps image artifacts on boot and every few minutes:

- a `pending` image artifact not updated for 5 minutes and a `running` one not updated for 45 minutes (above the
  worst legitimate provider call: 3 attempts of 10 minutes) MUST be marked
  `failed` with a readable cause (what stopped, whether the provider may already have billed, what to do next);
- the owner session MUST be told once, and ONLY through the `sessionKey` the runtime stamped on the artifact,
  resolved to the session's current name when the notice is sent. The free `sessionName` label MUST NOT be used as a
  target: any caller of `ravi artifacts create/update --session` can write it, so the notice would reach a session
  the caller has no access to. An artifact without a stamped key MUST be closed without notifying anyone and MUST
  record `notification_skipped`;
- the notice MUST be built from core values only (the artifact id, the status, a number of minutes); free fields of
  the artifact (provider, title, prompt, session label) MUST NOT enter it;
- an artifact older than 24 hours MUST be closed without notifying anyone and MUST record `notification_skipped`:
  asking a session to repeat a weeks-old request wakes it and may spend money for nobody;
- a failed notification MUST NOT undo the `failed` state and MUST be recorded as a `notification_failed` event;
- the sweep MUST write with a compare-and-set on `updatedAt` and MUST NOT close an artifact a worker updated after
  the sweep read it;
- statuses other than `pending` and `running`, and artifacts of other kinds, MUST NOT be touched.

The output folder of `ravi image generate` MUST exist before the provider is called: a write that fails afterwards
loses an image that was already billed.

## Known Failure Modes

- CLI blocks on provider generation and the agent has no durable object to track.
- A generated file exists but was never registered in artifacts.
- An artifact exists but has no event trail explaining how it was produced.
- A provider call fails and the failure disappears into command output instead of
  being persisted.
- The owner session never receives a completion/failure update.
- An image artifact stays `pending` or `running` forever because its worker died, and nobody is told.
- The output folder does not exist, so the file write fails after the provider already billed the image.
