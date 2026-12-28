---
id: console/salas
title: "Console Salas (profiles, requests and runner presence)"
kind: capability
domain: console
capability: salas
tags:
  - console
  - salas
  - pages
  - connectors
owners:
  - ravi-console
status: draft
normative: true
---

# Console Salas

## Intent

Salas are voice rooms with AI players. On a Page, a member keeps their own **agent profiles** and records
a **room request**. Pages reach it through the Pages connector host, as
`ravi.salas.*` (the SDK a page calls with `ravi.exec`).

Two words are kept apart on purpose:

- An **agent profile** is a description a member keeps: a name, a voice and a
  private persona, with a version. It is not an agent. Nothing in this module
  creates a Ravi agent on an installation, links a profile to one, or proves
  that an installation, an agent or a session belongs to anyone. A name or a
  session typed by a client is never proof of anything.
- A **room request** is a record that a member asked for a room. It is born
  `requested`, and this cut has no other status and no way out of it.

## Runner presence

A Page request records the verified site id. An old request without a site
cannot resolve. Request status remains `requested` even after an execution.
Only the trusted Console host can start a runner. Only the signed-in requester can ask an injected host to start or end a run.
The CLI has no such operation. Resolution alone confers no seat. See
Private execution visits for the separately authorized host operation.

- `startSalasRunner(request, launch)` runs on the trusted Bun host alongside the runner.
  It authenticates the same CLI envelope as resolution, reserves exactly one
  UUID per request and gives the host callback a fresh private directory.
  The callback starts the runner there without inheriting secrets, waits for
  readiness and returns `{exited, stop}`. On startup failure the callback
  must stop any child it started. The host owns cleanup and returns a handle
  with `close()` and `closed`. A stopped execution cannot reopen.
- Only GET /api/control/state on that directory's control.sock can attest
  the presence service's current execution. Require literal true in `open`,
  `room.running` and `room.ready` and pin `room.room_name` and
  `room.started_at` (Unix seconds). The host verifies the run and the same
  room object on every read. It must stop attesting as soon as service ends,
  even while the room object is published during cleanup. Missing fields,
  responses above 16 KiB or a read exceeding 1.5 s fail closed. No client address, status,
  user, association or agent is accepted. Persist only the execution and
  scope ids, name, start, observation and closure. Wait 500 ms between reads.
  Renew only with the original active site, request, project, installation
  and self-approved binding. Loss of any of these ends the run at renewal.
  Roles, project membership and entitlement are checked on launch and each
  resolution. A change in those alone can deny access without killing the process.
  A lost socket, changed incarnation, child exit or explicit close ends the
  run. After five seconds without renewal the lease cannot be revived.
- POST /api/cli/salas/resolve accepts exactly `{link}`, the literal
  `https://<active original Page host>/salas/<lowercase request UUID>`.
  It never fetches the link. Require the signed user session of ravi login,
  console.projects.read and x-ravi-actor-contact from the trusted daemon.
  Use the CLI actor's approved active binding, including for the executor's
  own contact. Require the same live installation, organization, requester,
  active project, project read, site and Salas feature with the intersected
  role. Recheck after waiting for a new observation of this execution.
  Allow four seconds for an in-flight read, the interval and a complete
  subsequent read. Only samples started after lookup count. Cap authorized
  lookups per installation and binding at 120/minute per Console process.
  This project read is separate from Page operations. It grants
  no seat or write and follows CLI read audit policy. It requires Salas
  access and entitlement without adding a token scope.
  Return only `{requestId,roomId,roomName,startedAt}`, no-store. Outside the
  scope or without live presence return NOT_FOUND. The daemon guards human
  turn provenance and pins the agent, session and execution on every use.
  Resolution does not prove a player joined or left.

## Page operations

The Page ids are for the page's own code, run by the person who is looking at
it. No agent runs them in a person's name:

- the voice Page chat offers its agent the executable connector actions of the
  site; `pages/chat/session.ts` leaves every `ravi.salas.*` id out of that
  list, also on a page that declares them, so the agent is never told of them
  and the page shell refuses an id that is not on the list;
- the text Page chat and the MCP server run only what the operation registry
  lists, and it does not list them.

## Caller

Every Page operation runs as a `SalasCaller` (`src/server/console/salas/context.ts`)
that an envelope builds from what the server verified. Nothing in it comes
from the request body:

- the person is the user of the verified session;
- the organization and the project are the ones the session was verified for
  (for a page: the site's).

The input of no operation names an owner, an organization or a project, and
unknown keys are refused (`payload_invalid`), so a client cannot set them.

The envelope for those ids is the Pages connector host (`surface: "page"`). The
services take the caller and the parsed input. A room request also requires
the original verified Page site. Two are deliberately not built yet:

- **Console API** (`/api/console/*`, contribution point `core/console-api`): a
  contributed route is given the workspace and nothing of the authentication
  state, so it cannot tell an impersonated session. A person-owned write needs
  that before it has a route.
- **CLI for these operations**: it needs `console.salas.*` scopes on the CLI session
  and a command in the local Ravi, which is a change to the public contract
  between the Console and the local Ravi.

## Access

All of these, in this order, for a page (`pages/connectors/host.ts`):

1. A Pages session of the site whose member still reads the site's project
   (`verifyPagesSessionForSite`: organization membership active and
   `project.read`, checked on every call). Guests have no member session.
2. The release the site serves lists the id in its `uses`. The Page ids are
   opt-in: never in the curated allowlist and never always-allowlisted.
3. The session is a `human_viewer` issued from a verified direct member
   sign-in. A claim code alone is insufficient. See "What private means here".
4. For a write, the request's `Origin` is exactly the page's host.
5. Except for joining an already open run as a project member (below), the feature `console.salas` is on for the member: the organization has the
   entitlement and the member's organization role holds
   `console.salas.access`. No default role but the owner holds that action,
   and no migration adds it to a role: an organization gives it to a role in
   its role settings.

Where the entitlement comes from depends on the distribution:

- **With the billing module (the hosted Console)** the feature is
  `entitlementRequired` and no plan includes it: it is off for every
  organization until an entitlement turns it on for that one.
- **Without billing (the open installation)** the module is `distribution:
  oss`, and an installation entitles every feature of a module it installs
  (`defaultEntitlementsService`). The entitlement is therefore on from the
  moment the Console is installed, for every organization of it, and nobody
  turns it on. What is left of the gate there is the role: the owner has
  the Salas management action from the start. Other readers may participate
  in a running room without that action as described below.

Project read suffices at the connector boundary. Each member reads and writes
only their own profiles and room requests. Entering an active project room
confers no access to its request details or the requester's profiles.
The administration view manages organization access only. An operator,
administrator or host cannot read a member's profiles or requests through it.

The catalog a page reads (`GET /_ravi/connectors/catalog`) answers the same as
exec. A `ravi.salas.*` action is executable only at the current revision,
with a direct member session and `console.salas` enabled. Live operations also require a host. The catalog checks entitlement for project participation separately from the management action.

## Project room participation

The original link identifies a request at one site. It conveys no authority.
All three operations are declared writes, revision 1, from a private Page on the
same origin. Verify the current release, own member session, organization,
project read access and organization entitlement. Keep the existing role gate
for the owner and for all five original actions. Joining an already open run
as another member requires project read, without a per-person invitation or
the profile management action. The only shared data is an admission to that
run. The original request, its title and requester remain private.

- `ravi.salas.rooms.enter` takes only `requestId`. Only the requester may start
  the trusted host. Return `runId, participantId, admissionId, role, expiresAt`.
  The deadline is an absolute Unix timestamp in milliseconds.
  The host consumes a reservation once for the same verified session. Recheck
  membership on consumption and before publishing after a wait.
- `ravi.salas.rooms.conduct` takes `requestId, runId, commandId, command` from the
  requester. Commands are free, directed and next. Deduplicate command UUIDs
  within a run. An accepted operation returns `runId, accepted: true`.
- `ravi.salas.rooms.end` takes `requestId, runId` from the requester. Retire
  before shutdown. Return `runId, closed: true` only after confirmed shutdown.
  A failed shutdown never allows another admission.

One injected host owns one registry and must preserve the runner's durable
reservation across processes. No configured host means non-executable catalog
entries and no effects. The host must enforce bounded membership leases and
stop media at expiry even when revalidation stalls. No production host is
configured here. No media key, raw session or private speaker data is returned.

The in-memory registry keeps a retirement marker for every closed request and
every failed start for its lifetime. Memory grows with the total number of
such requests. Before operating a persistent host, provide atomic, durable
one-time reservation across workers and restarts, set a capacity budget and
refuse new starts on exhaustion. Only discard a marker when durable storage
still prevents reopening the same request. A timeout alone is insufficient.

The origin is shared. A release with any non-private route contributes
no live room actions. Bind each pending reservation to the server-verified
active release. Each connection captures the opaque lowercase UUIDv4
`admissionId` from its own response and passes it to the authenticated host.
The host calls `take(caller, { requestId, runId, admissionId }, media)`.
Reject a missing or mismatched ID before any reservation cleanup. Never look
up the latest ID for a delayed connection. This value grants no authority.
Keep it out of links, logs and persistent storage. The participant ID may
remain stable across admissions. Issue a fresh admission ID after expiry,
consumption or release replacement. Only a retry of a live pending reservation
on the same release keeps its ID, including when the deadline shortens.

A fresh admission on a different release replaces the pending
reservation, verifier and deadline together. A late pickup from the prior
release cannot consume or erase the replacement. A retry on the same release
may shorten the deadline but cannot extend it. Keep the release ID internal.
Recheck the original site, release, action revision, request scope, direct
session, active membership, entitlement, role and project read before pickup.
An entry reservation lasts at most 30 seconds and never beyond the current
decision. Connector decisions expire at the earlier of session expiry and
seven seconds after the check began. Simultaneous pickups have one winner.
Re-admission for the same session requires the previous connection to leave.

The opening session remains responsible for the run even when its media
connection leaves. Recheck its own membership, site, active private release
with enter declared, requester identity, Salas role, entitlement and project
read independently of media, at least every three seconds or at expiry.
An eligible replacement release allows fresh admission without transferring
ownership. Check the owner during admission and pickup and bound each media
renewal by both decisions. Failure or expiry of the owner decision retires
the run for everyone before shutdown. Never elect a replacement owner.

The host supplies a distinct disconnect handle and terminal left promise for
each pickup. Recheck at three-second intervals or sooner on expiry. Revoke
on denial, host loss or timeout. A failed individual disconnect retires the
run. Require renewUntil on every connection, including at pickup. A remote
host must enforce the absolute Unix ms deadline independently,
accept renewUntil only for the same live connection before the last deadline,
and stop on missed renewal. Process-local timers alone cannot guarantee
network disconnection. A control sent before revocation can already have
taken effect even if its acknowledgment is denied. Retain up to 4096 command
IDs per run including failed sends. Changing the command on a retry conflicts.
The host must drain any in-flight controls and media before resolving closed.

Before activation, verify one durable reservation per request under restarts
and concurrent replicas, routing to the owning host and terminal shutdown
across processes. Verify that a client leaving cannot report a control-plane
disconnect failure. An actual loss of server-side control must still retire
the entire run, even when that interrupts other participants.
Measure latency and failure rates for owner checks under realistic participant
load before activation. A transient error in an owner check retires the run.

The current administrative preview counts holders of the Salas action. It
does not count all project readers eligible to join an existing run. Review
that scope before enabling a real host.

## What private means here

**Profile content stays off the read surface.** A Page runs as the visitor,
including when somebody else published it. The list query selects only
`agentId` and `version` for that member in this organization and project.
The output schema allows only those fields. No Salas response returns a
stored name, voice, persona or profile timestamps. This still reveals the
count, opaque references and versions to a release allowed to list them.
Page code can see values a visitor enters there and can perform declared
writes as that member. A direct sign-in does not prove a deliberate click.

**Direct sign-in is required for every Salas connector.** Both Console
Pages sign-in routes (start and optional) pass the authenticated server
state used to resolve the workspace. The server records only a classification
of the member sign-in on the one-time claim. WorkOS requires a user and
session with no impersonator. OIDC requires the verified identity bound to
the workspace user. The OIDC adapter receives no impersonation signal.
It cannot distinguish an administrator acting as a user inside the identity
provider from that user signing in directly. Redemption copies only the
classification to session metadata, never identity-provider details or a
value from Page input.

After verifying site and current membership, both the catalog and exec
require `isOwnMemberPagesSession(session)` from `pages/auth.ts`. Represented,
anonymous, guest, capture, incomplete and unclassified sessions (including
old claims and sessions) cannot use Salas. A member with an old session
must sign in again. Other connectors keep their own admission rules.

## Hosted administration

Under Account → Manage → Clients → the selected client, Salas is a section
beside Installations. Only an existing platform operator in a direct session
may preview or change the organization entitlement. A client owner is not an
operator. The generic bootstrap endpoint, plans, and role assignments cannot
enable it. No member data, project data, or role editor belongs here.

No entitlement is provisioned at installation. Open installations are unchanged.

The decision to turn Salas on or off for a client belongs to the existing
platform operator in this section, per client, with preview, confirmation,
reason and audit. It needs no new permission and no approval by the client's
owner. There is no code-level gate on top of that decision: no named test
client and no named Ravi release. An active client can be enabled; a suspended
client cannot. What protects room content is the Console itself: members sign
in directly and anyone without a member session gets `connector_session_required`.
Ravi's `pages ship` refuses Salas ids on a public route only from ravi#1489 on
(see "Before real Pages use it"); activation does not check that.

The section shows the state (Enabled or Off), one control ("Review activation"
or "Review revocation"), the privacy controls shipped in this release (shown
neutrally as "In this release", never as passed) and a collapsed "How access
works" with three lines: who can create rooms, who can join, who can host or
end. A screen finding that the card promises more than the code proves is fixed
by removing the promise, not by adding a disclaimer.

Turning an organization **off** only closes access. When the stored record is
this section's own unscheduled one and Salas is on, "Review revocation" is
enabled, also for a suspended client. A record from another source or with a
schedule is never changed: the control is disabled and the sentence it points at
says the access is managed by another source or a schedule. A record of another
source or a schedule answers 403, and so does a suspended client that is off
(except a repeat of the revocation that turned it off, which answers unchanged).
For an active client, a stale or foreign preview, or a request for the state it is
already in, answers 409.

The operator-only billing API at `clients/:organizationId/salas` previews the
organization state, eligible organization roles and aggregate number of active
members holding them. This is organization-wide, including future holders.
It is not a count of people who can open a particular project. A change
requires an explicit target state, confirmation of the current preview and
a reason. Recheck scope under the organization lock, reject stale confirmations
and never overwrite another source or a scheduled grant. Write the entitlement
and operator audit event atomically. A retry cannot repeat the transition.
Revoke without changing roles or removing data. Read the effective state again
before claiming success. Do not offer a request or an action that cannot run.

## Before real Pages use it

The publication check remains separate from Console admission. Open
installations must enforce the publication check from installation.

- The local Ravi's `pages ship` refuses `ravi.salas.*` on a route that is not
  private or protected_link from the change that merged as ravi#1489
  (`ravi.bot`, `src/pages/ship.ts`, `dev`). Installed versions before it know
  only `ravi.bases.*`, so a page that lists Salas ids can be shipped public from
  them. The Console does not read installation versions for activation; it still
  answers `connector_session_required` to anyone without a member session, so a
  public page exposes no room content.

A profile or a request of another person, of another project or of another
organization answers `404 not_found`, exactly as one that does not exist.

## Operations

`src/shared/salas/contract.ts` holds the inputs, outputs and limits.

| Pages connector id | Class | Input | Output |
| --- | --- | --- | --- |
| `ravi.salas.agents.list` | read | `{}` | `{ items: [{ agentId, version }] }` |
| `ravi.salas.agents.create` | write | `{ name, voice, persona?, idempotencyKey }` | `{ agentId, version }` |
| `ravi.salas.agents.update` | write | `{ agentId, expectedVersion, name?, voice?, persona?, idempotencyKey }` | `{ agentId, version }` |
| `ravi.salas.rooms.request` | write | `{ title, idempotencyKey }` | `{ requestId, status: "requested", link }` |
| `ravi.salas.rooms.requests.get` | read | `{ requestId }` | `{ requestId, title, status: "requested", createdAt }` |

- `name` (1-24) and `voice` (1-40) are one-line labels, trimmed; `title`
  (1-80) too. `persona` is free text up to 900, not trimmed. Lengths are
  UTF-16 code units, measured after the trim. Control characters are refused
  (line breaks and tabs are fine in `persona`). `voice` is a label: this cut
  checks it against no provider.
- The host's validator is the contract. The JSON Schema the catalog publishes
  agrees with it on keys, required fields, identifiers, idempotency keys and
  versions (`expectedVersion` is an integer from 1 to 9007199254740991, the
  largest safe integer; the host accepts none above it), and cannot agree on
  text, in both
  directions: `maxLength` counts code points of the raw value, so a value with
  characters outside the Basic Multilingual Plane may pass the schema and be
  refused by the host, a label padded with whitespace may be refused by the
  schema and accepted by the host, and a label of whitespace only passes the
  schema and is refused. The published descriptions say this. A page that
  validates with the schema before calling still has to handle
  `payload_invalid`.
- A profile starts at version 1. An update names the version it read
  (`expectedVersion`) and at least one field; a version that is not the stored
  one is `409 version_conflict` and changes nothing. Every applied update adds
  1, also when the new value equals the old.
- `agents.list` revision 2 removes the profile fields from the response.
  Every active route declaring this action must use v2 before the host
  offers it. See "Migrating connector revisions" below.
- `rooms.request` revision 2 adds a required link. The closed revision 1
  schema excludes it. An old snapshot fails before writing with
  `connector_capability_unsupported` until the Page is republished.
  The server builds `link` from the verified active
  site's default hostname and request UUID. It identifies a request only.
  It does not imply an open room, a navigable Page route or access.
- Request `createdAt` is in epoch milliseconds.
- A member owns at most 20 profiles in a project and has at most 10 requests
  in a project (`409 limit_exceeded`). A request never leaves `requested` in
  this cut, so the second limit is a lifetime one until a later cut gives
  requests an end.

Codes a page may receive from these ids, next to the common exec codes:
`payload_invalid` (400), `not_found` (404), `version_conflict`,
`idempotency_conflict` and `limit_exceeded` (409). The body is `{ error }`
only.

## Idempotency

Every write carries an `idempotencyKey` (8-128 characters of letters, digits,
`.`, `_`, `:`, `-`). The record (`salas_operations`) is scoped by project,
person and operation, and has no expiry:

- the same key with the same request answers what the first call answered
  (`{ agentId, version }` or `{ requestId, status, link }`) and writes nothing.
  A room replay requires the original site. A different or missing origin
  yields `409 idempotency_conflict` even within one project. For
  an update that means the version the first call produced, even though the
  repeat names a version that is no longer the stored one;
- the same key with a different request is `409 idempotency_conflict`;
- another person using the same key is unrelated to it.

The record keeps ids, a version and the sha256 of the request, never a name,
voice, persona or title.

## Writes

Each write is one transaction that holds an advisory lock on (project,
person): the idempotency lookup, the limit count, the row, the idempotency
record and the audit event commit or roll back together, and two writes of the
same person in the same project never interleave.

The first thing the transaction does after that lock, before it answers even a
replay, is to read the project row of the caller's organization with a share
lock, and it keeps that lock until it ends. A project can move to another
organization (`admin/projects.ts`), and the move updates the project row and
then every project-scoped table. With the lock, a move that starts while a
write is open waits for it and carries what it wrote, and a write that starts
while a move is open waits for the move and then finds no project under the
caller's organization (`404 not_found`), so no Salas row is ever left under an
organization its project has left. Share locks do not conflict with each other:
writes of different members go on in parallel.

Audit events (`audit_events`): `salas.agents.create`, `salas.agents.update`
and `salas.rooms.request`, with the person as actor, the row as target and, as
metadata, the surface, the page site, the version and the names of the fields
an update changed. Never a value.

## Tables

Prefix `salas_`, owned by the module `salas` (`distribution: oss`):
`salas_agent_profiles`, `salas_room_requests`, `salas_operations`. All three
carry `organization_id` and `project_id`, so they are in the core's list of
project-scoped tables and follow a project that moves to another organization.
`salas_room_requests.status` has a check that admits `requested` only.
Deleting a user deletes their profiles, requests and records.
`salas_room_runs` is a child of a request with a cascading primary key.
Scope comes through that request. A move does not transfer the original
installation or its actor binding to another organization.

## Migrating connector revisions

Catalog and exec see the active release for a host. They cannot distinguish
the calling route. The host therefore checks each Salas action across all
routes that declare it. If any of those routes pins an incompatible revision,
the catalog marks the action unavailable and exec answers
`400 connector_capability_unsupported` before dispatch. This includes a
uniformly old release. A route omitting the action contributes no pin, but
all routes share the host's effective permissions.

- **Hosted.** If A and B both declare `agents.list` v1, updating B alone to
  v2 preserves A at v1. Both routes must wait to list. Other compatible
  Salas actions keep working, and other connectors retain the highest
  revision rule. Update A to v2 to restore the list for the host. The
  same holds in reverse order. A single combined release avoids this gap.
- **OIDC.** A partial migration with different effective grants returns
  `409 publish_origin_grants_conflict` before activation. The previous
  release remains active. Prepare both v2 artifacts without activating
  either individually. Every route on the origin must have identical
  effective grants including revisions, even for unrelated actions.

For a combined migration, finalize the new artifact versions without a
publish block. Submit one `POST /api/console/pages/sites/{siteRef}/releases`
with `projectRef`, `activate: true` and a `routes` entry for each affected
path, preserving match type, visibility and route settings and referencing
the corresponding new `artifactVersionId`. Unchanged routes are preserved
by default, so include every route with an old pin. Verify the active
release and the executable catalog before relying on the v2 response.
Do not use the old name, voice, persona or timestamp fields.

## Tests

`src/server/console/pages/auth.test.ts` exercises both start and optional
sign-in, claim redemption, catalog and all five connector executions with in-memory
records and synthetic services. It checks that denied sessions never reach
a Salas service and a Bases read keeps its own admission rules. A new
sign-in restores Salas access without upgrading an old session in place.
The PR checks also run the two-route release migration in `publish.test.ts`
against in-memory repositories in both modes, including catalog and exec.

`src/server/console/salas/presence.db.test.ts` uses the same database gate,
real CLI sessions and a private Unix control server. It covers isolation,
revocation while waiting, startup failure, restart, exit, closure and expiry.

`src/server/console/pages/connectors/salas.db.test.ts` (gate
`SALAS_TEST_DATABASE_URL`)
drives the five ids from the exec client of the Pages runtime through the
connector host to Postgres, with real sign-ins and memberships. Catalog rules
are in `pages/connectors/catalog.test.ts` (the published schemas, read by a
JSON Schema validator, and the host's validator are held to the same answers
there, and the text cases where they differ are pinned in both directions); the catalog projection in
`pages/connectors/host.test.ts`; the feature gate in `feature-access.test.ts`.
`entitlements.test.ts` holds what an installation without billing gets.
The database suite also runs the real gate with nothing stood in (an
entitlement and a role row that holds the access, and each without the other)
and a project move overlapping a write, in both orders.

## Private execution visits

POST /api/cli/salas/visits runs **in the trusted Bun process that owns the
execution**. A different process, a restart, or a launch without a visit
host cannot control it. No public launch or relay discovery. No bearer,
database URL or runner secret crosses from the Console to the runner.
The daemon uses the existing CLI login and verified contact binding as for
resolve. The HTTP request identifies neither the acting agent nor the source
human turn. Check project write in addition to project read and Salas access,
and require both `console.projects.read` and `console.salas.write` on the
authenticated CLI session before dispatch and after observation. A Page
connector's write scope cannot supply a CLI session scope. Default CLI
sessions lack Salas write. This change does not issue it, expand the login
defaults or modify credentials. Only isolated fixtures simulate that scope.
A real pilot would require separately authorized session issuance.

Attribute the delegated write once, on the initial check. The final lookup
re-authenticates and repeats both write checks without recording a second
delegated operation. Count visits against the installation and binding only
after authorization (120 per minute). Earlier denials still incur the cost
of authentication and any actor audit and are outside this bucket.

The heartbeat checks durable run origin (including installation and binding)
and the host policy and command proof. It does not hold the bearer or reload
the CLI session, project write permission, role or entitlement. Revocation
of those is enforced on the next request or final authorization check. An
idle visit can retain the remainder of its current lease (at most seven
seconds) before cancellation. Cleanup has its own bounded deadline below.

The launcher and route must share one process and one module instance.
Before a pilot verify this affinity and that an actual client disconnect
aborts the route request through the deployed HTTP stack. Direct handler
tests and the disposable Unix server do not establish either property for
that stack. Missing affinity denies the visit. If a disconnect is not
propagated, automatic expiry remains the cancellation mechanism.

Two independent conditions are mandatory. The host policy
`authorize(scope)` selects the permitted agent and profile. A separate
`verifiedCommand(attempt)` lookup must already hold an authorized command
from an independent, trusted issuer. It receives **only** the attempt UUID.
No default issuer, fallback to policy, HTTP proof upload, or production
wiring exists. A launcher without both sources cannot serve visits.

The issuer supplies {scope, agentId, profile, originId, commandId}. Match
the complete scope by value: organizationId, projectId, host, requestId,
installationId, bindingId, contactId, userId, executorId, roomId, entry,
op, attempt and until. Match agent and profile to policy and profile to the
request. Use nonblank opaque ids of at most 256 characters. For join,
originId = commandId identifies one verified human order. Bind that origin
and agent to this entry. For renew, require a new commandId for an authorized
continuation of this same order. For leave, require a new commandId for a
later verified human order from the same person, agent, session and thread,
referencing the original originId. Never reuse a commandId in a run, even
after a failed effect. Check before dispatch, again after observation, and
recheck the last accepted proof on every heartbeat. Keep that record live
until the replacement renewal has been confirmed. Expiration of the old
lease wins over an in-flight renewal. A missing, replaced or revoked record
cannot confirm or extend a visit.

The trusted issuer must validate human provenance independently of the
executor login, pin the source conversation and agent, prevent reissuance
of a human order and expose only live decisions. The issuer and its
authority must be isolated from the app and agents with shell access.
A same-user broker sharing its login with agents is insufficient. The
consumer sends the unchanged request only after that command is authorized
out of band. Never build the record from the HTTP request or trust an
asserted identity, header, profile, or the fact that an execution is armed.

The record authorizes the exact command. It does not identify the process
delivering it. Another holder of the same login and exact request can
deliver it first. The first accepted delivery consumes the attempt before
the effect, even if the effect fails. An otherwise eligible duplicate
in the same live run returns 409.

### Evidence required before a private pilot

The Console keeps accepted proofs and replay checks in memory for the run.
The delegated CLI audit records the actor but cannot establish which human
order authorized a visit. The lab uses temporary test records only.

Before enabling even one room and one agent, require an isolated issuer
with a separately approved, finite retention period. For every authorized
join, renew and leave it must retain the decision time, user, installation,
requestId, roomId, entry, attempt, op, agentId, originId and commandId.
At issuance, set the deletion deadline to the decision time plus the
approved period. It must cover the pilot and its post-run review. Neither
revocation nor run closure may erase the evidence early. Purge it at the
deadline even if the run never reports closure. Never store credentials,
message text or media in that record. Historical evidence cannot authorize
a request or prove that the runner executed it.

Keep the pilot disabled until the period is defined and retention and
deletion have been verified, alongside explicit host and session approval,
verified human provenance, process affinity, disconnect propagation and
terminal runner evidence. This change provisions none of those services.

### Visit operations

Accept only {link, roomId, entry, attempt, op, profile, until}. Use the
literal original Page link, lowercase UUIDs, join/renew/leave, ravi/nina
and a Unix millisecond deadline at most seven seconds ahead. One stream
per execution at a time. Never reuse an entry or attempt in that run.
No queuing. Recheck authorization, run liveness and deadline after proof.
The trusted adapter checks the runner reply and observes the exact guest
on join and its absence on leave. Require a fresh observation on renew.
Only then return {roomId, entry, attempt, state} with connected for join
and renew, disconnected for leave. Responses are no-store. Drop the stream
at expiry even during a pending renewal, on loss of authority at recheck,
on uncertain execution or on run closure. Lost requests cannot prolong it
without another renewal. Bound each visit to 45 minutes and each execution
to 8192 accepted operations. No secret, guest list or control address in
the public contract. Test adapters and preauthorizations are lab-only.

### Absolute command deadline

The private adapter requires `Visit.command(op, until)` for join and leave.
Pass the earlier of the verified order's absolute Unix millisecond deadline
and the current visit deadline, including any confirmed renewal. Keep the
original order intact for verification. Delay during authorization,
stream setup or transport consumes the original
budget. Never start a fresh seven-second window. Reject a missing or
expired deadline. Renewal continues to use `observe(true)`.

For join, carry the earlier of that deadline and any stricter local limit
through the adapter and relay to the media process. Immediately before
admission, the runner must refuse to publish a player at or after that
instant, even if the withdrawal message has not arrived. The integration
test must compare the media deadline with the original order and check
admission events when readiness arrives late. A later empty guest list
alone cannot establish that no admission occurred.

The deadline limits a requested operation. Safety withdrawal through
`close()` remains unconditional, including after expiry or cancellation.
It still requires terminal evidence and an independent guest sample.

### Runner guest monitoring

For a visit-enabled run, `room.guests` on the private control socket lists
only ready live visit players. It is a point-in-time report from the runner,
independent of the adapter receipt. It does not verify platform membership
or prevent a transient activation between observations.

Require an empty list at startup and while idle. On each heartbeat, require
exactly the confirmed guest, including during renewal. While joining,
leaving or retiring, allow either an empty list or that single entry.
Discard a guest comparison if the visit or its phase changed during the
read. Never use that sample to confirm a command or terminal cleanup.
Stop the run on a stable mismatch, including a guest that reappears after
retirement. Launches without a visit host retain their presence-only checks.

### Terminal closure of a visit

The private host opens an inert stream for one entry. Before dispatch the
adapter must expose a per-entry `readonly closed: Promise<void>`. A missing
promise fails closed before invoking the command. The host calls synchronous,
idempotent `close()` on abort, expiry, revocation, uncertain outcome, normal
departure and run shutdown. This signals immediate cancellation, including
during player startup. The adapter must suppress any pending activation,
retire already dispatched effects and prevent late replies or cleanup from
touching a successor. A local socket close alone cannot prove this.

Resolve `closed` only after the runner has stopped that entry, removed its
guest and guaranteed no outstanding work can recreate it. Reject on uncertain
cleanup. The Console holds the slot until that acknowledgement and an
independent observation of an empty guest list in the same room. Allow at most
two seconds total for both. Missing, inconsistent or late evidence disables
visits and stops the run. This cleanup window never extends the lease or
permits confirmation. A blocked command or observation need not settle for
cleanup to complete. Leave also requires a valid command after cleanup.
A new visit requires its own fresh authorization and entry.

On run shutdown, including revocation of the binding or installation,
unregister the service immediately and start marking the run closed in
the database while retiring the visit. Call runner stop after both finish.
The two-second budget covers acknowledgement and observation together.
Database latency, event loop stalls and physical runner stop can add time.
The deadline bounds the slot reuse decision. Physical departure can take longer.

An adapter must prove this behavior under interrupted startup before any
pilot. The lab can witness retirement inside the offline runner. No remote
acknowledgement protocol or production issuer is provisioned by the Console.
