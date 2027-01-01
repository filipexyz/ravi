---
id: console/managed-runtime
title: "Console Managed Runtime"
kind: capability
domain: console
capability: managed-runtime
tags:
  - runtime
  - cloud
  - firecracker
  - enterprise
  - security
  - billing
owners:
  - ravi-console
status: draft
normative: true
---

# Console Managed Runtime

## Intent

Console Managed Runtime is the Ravi Cloud control plane for running long-lived,
governed Ravi agent sessions through managed customer runtime instances and
isolated execution sandboxes.

Managed Runtime is the provisioning and execution substrate for managed
installations shown in `console/ravi-control`. Ravi Control owns the
organization-level product identity, chat, access, operation, connection, and
activity semantics.

It turns the local-first `ravi.bot` runtime model into a hosted product without
moving the operator's infrastructure policy into the runtime (`src/`, the daemon and the CLI).

The managed runtime MUST preserve Ravi's existing provider contract:

```text
session prompt
  -> runtime placement decision
  -> managed runtime instance or sandbox lease
  -> governed runtime execution
  -> canonical RuntimeEvent stream
  -> Console/session/agent delivery surfaces
```

## Boundary

Managed runtime belongs to Ravi Console and Ravi Cloud.

The Console code of the managed runtime is published in this repository under
the MIT license (`apps/console`, module `managed-runtime`, distribution `cloud`),
and the open distribution does not install it. The local runtime (`src/`, the
daemon and the CLI) owns the local runtime contract and MAY later consume a
public Console lease/event API. It MUST NOT own:

- host scheduling policy;
- Firecracker host management;
- customer isolation policy;
- billing and quota enforcement;
- secret custody;
- managed runtime image policy;
- enterprise network controls;
- cloud incident response.

What is not in the repository at all is the operator's own configuration: host
inventory, addresses, credentials and secret custody, provider accounts and the
runbooks' real values. The repository holds the code and placeholders.

Changes to the public Console <-> OSS contract, event schema, runtime provider
contract, permission model, or local daemon semantics require explicit approval
from the product owner before implementation.

## Product Model

Managed runtime is a governed execution and placement layer, not a new model
provider. Managed Ravi P0 supports Codex only. Other providers remain part of
the future provider-neutral model, but they MUST NOT expand the first delivery,
image matrix, credential boundary, UI, or acceptance suite.

Claude, Codex, Pi, and future engines remain runtime providers. The managed
runtime decides where the provider process and Ravi runtime authority run:

```text
RuntimeProvider: claude | codex | pi | ...
RuntimePlacement: local | cloud | auto
```

`local` means the current local `ravi.bot` daemon executes the provider.

`cloud` means Console provisions or resumes a managed sandbox and executes the
same provider contract inside that sandbox.

`auto` means Console may choose local or cloud according to policy, entitlement,
capacity, data residency, and security posture.

Provider-managed execution harnesses, such as Claude Managed Agents, are
implementation backends underneath Ravi-managed execution. They MAY own remote
provider resources such as agent configurations, environments, sessions,
scheduled deployments, outcomes, and event streams, but Ravi MUST still own the
task, profile, schedule, actor, authorization, audit, event normalization, and
usage/cost record. Detailed rules for the Claude Managed Agents adapter live in
`console/managed-runtime/claude-managed-agents`.

Cloud placement has two product shapes:

- managed runtime instance: a persistent Ravi runtime environment for one
  organization, project, customer boundary, or managed agent package;
- execution sandbox: a disposable Firecracker microVM or equivalent substrate
  used for one lease, one turn, one tool run, or another bounded execution unit.

Managed Ravi P0 uses one persistent Firecracker microVM as the managed runtime
instance boundary. That microVM contains one full Ravi installation, one
initial agent, its local-first state, local NATS, the Ravi daemon/SDK gateway,
and Codex runtime dependencies. It is not recreated for every turn.

Long-lived sessions are durable Ravi sessions inside that managed instance.
Later versions MAY introduce short-lived per-turn or per-tool sandboxes beneath
the instance, but nested/disposable execution is not a P0 dependency and MUST
NOT obscure the one-instance/one-Ravi lifecycle shipped first.

## Architecture

The target architecture for P0 is:

```text
Console UI / API / product authority
  -> managed instance desired state + operation ledger

ravi-runtime-control / hostd on the dedicated host
  -> outbound Console claim/report/reconcile API
  -> generated Ravi Deck SDK over loopback
     -> Firecracker lifecycle for one persistent Ravi microVM
  -> @ravi-os/sdk over a private guest-control boundary
     -> canonical chats.ensure/messages.create/read
     -> chat and session streams
     -> governed runtime controls
```

The runtime control plane owns identity, authorization, placement, leases,
quotas, audit, secret issuance, event ingestion, and billing events.

Managed runtime instances own bounded customer-local runtime mechanics: durable
Ravi session state, local-first cache, workspace state, provider process
supervision, task/trigger runners when enabled, artifact staging, and sandbox
dispatch. They MUST operate with delegated authority from Console and MUST NOT
be treated as the source of truth for organization policy, billing, or secret
custody.

`ravi-runtime-control` and `ravi-runtime-hostd` MAY begin as one deployable
service, but their responsibilities remain distinct. Runtime-control owns the
private connection to managed Ravi and translates Console-authorized operations
into the Ravi SDK. Hostd owns host registration, capacity admission, Deck
orchestration, reconciliation, and cleanup verification. Hostd MUST consume
Deck through the generated loopback SDK. It MUST NOT duplicate Deck's client,
shell out to user-controlled commands, or write Deck state directly.

Console product code targets a Ravi-owned connection abstraction. P0 implements
`private_ravi_sdk`; a later `remote_relay` adapter MUST fit the same session and
authorization contract without changing product identity. Detailed readiness
and acceptance rules live in `console/managed-runtime/readiness`.

The sandbox runner owns only one lease at a time and MUST emit canonical runtime
events. It MUST NOT bypass Console authorization, issue its own long-lived
credentials, or write directly to product databases.

## Data Model

The Console SHOULD materialize these records:

```text
runtime_hosts
  id
  provider                    -- ovh | hetzner | aws | local-lab | other
  display_name
  hostname
  region
  environment                 -- development | staging | production
  status                      -- provisioning | active | degraded | draining | disabled
  placement_classes_json
  capacity_json
  health_json
  last_heartbeat_at nullable
  created_at
  updated_at

runtime_images
  id
  name
  version
  architecture                -- x86_64 | arm64
  base_os
  provider_support_json       -- claude/codex/pi support matrix
  kernel_ref
  rootfs_ref
  digest
  status                      -- building | active | deprecated | disabled
  created_at
  updated_at

runtime_leases
  id
  organization_id
  project_id nullable
  agent_id nullable
  session_key nullable
  managed_runtime_instance_id nullable
  runtime_provider
  runtime_model nullable
  placement                   -- cloud
  host_id nullable
  image_id
  sandbox_id nullable
  status                      -- requested | assigned | booting | running | draining | completed | failed | expired | revoked
  lease_token_hash
  lease_expires_at
  limits_json
  safe_metadata_json
  claimed_at nullable
  started_at nullable
  completed_at nullable
  revoked_at nullable
  failure_code nullable
  created_at
  updated_at

managed_runtime_instances
  id
  organization_id
  project_id nullable
  host_id nullable
  image_id nullable
  installation_id nullable
  display_name
  desired_state               -- running | stopped | deleted
  observed_state              -- provisioning | starting | ready | stopping | stopped | restarting | degraded | deleting | deleted | failed
  provisioning_phase nullable
  failure_code nullable
  runtime_version nullable
  placement_class
  local_state_ref nullable
  sync_cursor_json
  safe_metadata_json
  last_heartbeat_at nullable
  created_at
  updated_at

managed_runtime_operations
  id
  organization_id
  project_id nullable
  instance_id
  actor_type
  actor_id
  action                      -- create | start | stop | restart | retry | delete | backup | restore | rotate_controller
  idempotency_key
  status                      -- pending | claimed | running | succeeded | failed | cancelled
  phase nullable
  progress_percent nullable
  claim_owner nullable
  claim_expires_at nullable
  attempt_count
  safe_input_json
  safe_result_json nullable
  failure_code nullable
  started_at nullable
  completed_at nullable
  created_at
  updated_at

managed_runtime_connections
  id
  organization_id
  instance_id
  kind                        -- private_ravi_sdk | remote_relay
  status                      -- connecting | online | stale | offline | revoked
  protocol_version
  safe_endpoint_ref nullable
  credential_ref nullable
  last_connected_at nullable
  last_heartbeat_at nullable
  revoked_at nullable
  created_at
  updated_at

managed_runtime_sessions
  id
  organization_id
  project_id nullable
  instance_id nullable
  lease_id nullable
  host_id nullable
  sandbox_id nullable
  runtime_provider
  runtime_model nullable
  provider_session_state_json nullable
  status                      -- starting | active | idle | completed | failed | interrupted | expired
  started_at nullable
  ended_at nullable
  created_at
  updated_at

managed_runtime_events
  id
  organization_id
  session_id nullable
  lease_id nullable
  host_id nullable
  sandbox_id nullable
  source_event_id nullable
  event_type
  sequence
  severity                    -- debug | info | warning | error
  safe_payload_json
  created_at
```

`runtime_leases.lease_token_hash` stores only a hash. Plain lease tokens are
available only at issuance time and MUST expire quickly.

Raw prompts, tool inputs, provider outputs, and workspace artifacts MUST follow
their own redaction and retention policy before being persisted as product
events. `safe_payload_json` MUST be bounded and safe for operator display.

`managed_runtime_operations.idempotency_key` MUST be unique within the
authorized instance/action scope. Desired state and observed state MUST remain
separate so reconciliation can recover after Console, runtime-control, Deck, or
guest failure.

## Managed Instance Lifecycle

Managed Ravi P0 is driven by durable desired state and operations, not a
request that stays open while a VM boots.

Create flow:

1. Console authorizes actor, organization, project, entitlement, size preset,
   and the fixed Codex provider.
2. Console creates the managed-instance identity and one idempotent create
   operation, then returns immediately.
3. Runtime-control claims the operation and verifies host/image readiness.
4. Hostd reserves capacity and calls the generated Deck SDK to create/start the
   Firecracker microVM.
5. The guest consumes one single-use bootstrap grant, creates unique Ravi
   identity/state, starts the daemon and initial agent, and reports readiness.
6. First boot creates a narrow Ravi SDK controller context. Runtime-control
   retrieves it exactly once through the private host-only claim gate using a
   separate short-lived token whose hash was authenticated in the bootstrap.
7. Runtime-control validates session list/read/send, the session stream, and
   explicit interrupt authority for the primary managed session.
8. Console records observed `ready`, connection health, versions, and safe
   provenance.

Start, stop, restart, retry, backup, restore, controller rotation, and delete
use the same operation/reconciliation model. A successful API response from
Deck or Ravi SDK is evidence, not final truth; runtime-control MUST verify the
observed state and cleanup.

## Managed Instance Foundation API

The first product-facing desired-state API is project scoped:

```text
GET  /api/console/projects/:projectRef/managed-runtime/instances
POST /api/console/projects/:projectRef/managed-runtime/instances
GET  /api/console/projects/:projectRef/managed-runtime/instances/:instanceId
POST /api/console/projects/:projectRef/managed-runtime/instances/:instanceId/operations
```

Create accepts only the fixed `codex` provider, a bounded display name,
placement class, optional model, and an idempotency key. It persists the
instance plus a `create` operation atomically and returns `202` with safe
instance and operation projections. It does not wait for VM boot.

The operation mutation accepts `start`, `stop`, `restart`, `retry`, `delete`,
`backup`, `restore`, or `rotate_controller`, plus a bounded idempotency key and
only action-specific safe references. A repeated request with the same
authorized scope, action, and key returns the original operation and MUST NOT
create another instance or side effect.

`retry` is a durable recovery envelope, not a generic create alias. Console
MUST bind it to the latest failed retryable operation, persist that operation's
canonical action/id and only its validated action-specific safe input, and keep
the existing desired state. Runtime-control MUST resume the bound action. For a
restore whose Deck replacement already exists, retry MUST recognize the exact
failed restore operation reference and continue validation, controller rotation,
and final stop without creating another replacement VM.
All downstream authority issuers, including controller rotation, MUST validate
the retry envelope's canonical effective action instead of rejecting the outer
`retry` action or treating it as a new create.

Read responses MAY expose desired state, observed state, provisioning phase,
coarse failure code, runtime/image versions, timestamps, operation progress,
and connection kind/health. They MUST NOT expose control tokens, claim owners,
private network addresses, `credential_ref`, raw `safe_endpoint_ref`, provider
credentials, bootstrap grants, or guest runtime contexts.

Runtime-control consumes the durable queue through the existing protected
internal namespace:

```text
POST /api/internal/runtime/operations/claim
POST /api/internal/runtime/operations/report
POST /api/internal/runtime/bootstrap/issue
```

`operations/claim` atomically claims at most one eligible pending operation for
a bounded owner and TTL. When a controller supplies placement, Console MUST
skip work assigned to another host instead of letting an incompatible oldest
operation starve that host's queue. A host MAY claim lifecycle, backup,
controller-rotation, and delete work for one of its existing instances across
an immutable image revision; that maintenance claim preserves the instance's
recorded image binding. Only `create`/`retry` can establish image placement, and
they require the exact active image selected by the controller. An unplaced
delete MAY be claimed to converge an instance that never reached provisioning.
`operations/report` is accepted only from the current claim owner, advances
operation phase/progress/status and instance observed state, and MAY upsert a
safe connection health record. Claim expiry makes an unfinished operation
eligible for another compatible controller; it never changes desired state by
itself.

Both internal operations require the runtime control bearer boundary. Reports
MUST reject cross-instance, stale-owner, regressive progress, invalid terminal
state, and unsafe payload attempts. Terminal failure stores a coarse
`failure_code`; terminal success is not enough to mark an instance `ready`
unless runtime-control also reports verified guest and connection evidence.

`operations/claim` MAY include one active Console host id and one active image
id as an atomic placement decision. Both ids MUST be supplied together. The
claim fails before side effects when the host is unavailable, the image is not
active for Codex, or a provisioning operation conflicts with existing
placement. Maintenance and delete operations remain pinned to their existing
host, preserve their existing image id, and are skipped by other hosts.

`bootstrap/issue` is accepted only for the current unexpired `create` or
`retry` claim owner after placement. Console derives organization, project,
instance, host binding, image digest, runtime model, controller policy, and
initial agent from canonical state. Runtime-control supplies only the claimed
operation id and the Deck VM id. Console signs the exact bootstrap bytes with
an environment-backed Ed25519 key and returns bounded base64 payload/signature
material plus safe digests. The private signing key, Ravi context keys, Deck
credentials, and browser authority are never returned or persisted in audit.

Issuance also returns one random `credentialClaimToken` only to the authenticated
runtime-control caller. The exact signed payload contains only its SHA-256 hash.
Runtime-control keeps the plaintext token in root-only host custody until the
guest is fully ready, claims the narrow controller credential once from the
private guest readiness gate, and then erases the token. The guest atomically
removes the credential and claim metadata before returning the credential.
Neither plaintext value may enter Console product rows, audit, logs, Deck state,
browser responses, bootstrap media, or process arguments; connection state
stores only an opaque credential reference.

## Lease Lifecycle

The control plane MUST issue a lease before any host starts a sandbox.

Lease flow:

1. Resolve organization, user or agent actor, project, session, provider, model,
   placement, and entitlement.
2. Verify the requested provider and tools are allowed for the organization and
   agent.
3. Select an active host with compatible architecture, image, capacity, and
   data-residency policy.
4. Create a short-lived lease with resource limits and safe bootstrap metadata.
5. Deliver the lease to hostd over a protected control channel.
6. Hostd boots the sandbox and injects only the lease token plus bounded
   bootstrap config.
7. The sandbox validates the lease with the control plane before provider
   execution.
8. Runtime events stream back to the control plane and are persisted/audited.
9. Terminal state completes, fails, expires, or revokes the lease.
10. Hostd destroys the sandbox and reports final cleanup state.

The lease token MUST be scoped to one lease, one organization, one sandbox, and
one short TTL. It MUST NOT authorize unrelated provider calls, host operations,
or organization-wide data access.

## Existing Lease Smoke API

The existing operator-only lease APIs remain valid control-plane foundation and
supporting test evidence. They do not by themselves implement the current
Managed Ravi P0 product, one-click provisioning, persistent VM lifecycle, or
Ravi SDK chat.

The initial internal API namespace is:

```text
POST /api/internal/runtime/hosts/register
POST /api/internal/runtime/hosts/heartbeat
POST /api/internal/runtime/images/register
POST /api/internal/runtime/leases/request
POST /api/internal/runtime/leases/claim
POST /api/internal/runtime/leases/validate
POST /api/internal/runtime/leases/revoke
POST /api/internal/runtime/events
```

Host/image/lease request/revoke operations MUST require an operator/runtime
control bearer token configured as `RAVI_RUNTIME_CONTROL_TOKEN` or a stronger
private control boundary. This token MUST NOT be sent to sandboxes.

Lease claim, lease validation, and managed runtime event ingest MAY use the
short-lived lease token directly. The server MUST hash the presented token and
match it against `runtime_leases.lease_token_hash`; it MUST NOT persist the
plaintext token.

`leases/request` is the only P0 operation that returns the plaintext lease
token. That response is the issuance/delivery moment. Subsequent APIs MAY
accept the token as proof of possession, but MUST NOT return it again.

`leases/validate` SHOULD create or update the corresponding
`managed_runtime_sessions` row and return only bounded bootstrap metadata:
organization, project, managed instance/session, provider, model, image ref,
limits, and safe metadata.

`events` accepts bounded `managed_runtime_events` batches. Terminal event types
such as `turn.complete`, `turn.failed`, `runtime.completed`,
`runtime.failed`, `sandbox.completed`, and `sandbox.failed` SHOULD update the
lease/session terminal state.

The P0 internal API MUST be extractable into a future runtime-control Worker or
daemon without changing the product ownership model. Console remains the source
of truth for policy, DB records, secret custody, audit, and billing facts.

## Existing Outbound Hostd Smoke

When Console is deployed on Vercel, it MUST NOT be treated as a process that can
join a private Tailscale/WireGuard network or call host-local admin APIs
directly.

The existing control-plane smoke path is outbound-only:

```text
runtime-hostd on the dedicated host
  -> HTTPS Console internal runtime API
  -> register host/image
  -> request one smoke lease
  -> claim and validate the lease
  -> execute process-smoke driver
  -> emit canonical RuntimeEvent batch
  -> terminal state completes the lease
```

The `process-smoke` driver MAY be used only to validate the Console API,
hostd control loop, lease lifecycle, token redaction, managed runtime event
ingest, and trace provenance plumbing. It MUST NOT be marketed or accepted as
the customer isolation boundary.

Customer traffic, provider credentials, shell execution, workspace mutation, or
untrusted tool execution MUST wait for the Firecracker driver or another
approved VM-grade sandbox with resource and egress controls. Process smoke does
not satisfy any managed-instance readiness, Deck lifecycle, guest SDK, tenant
isolation, persistence, cleanup, or remote E2E acceptance gate.

## Managed Instances And Long-Lived Sessions

Managed runtime is not limited to per-turn disposable execution.

A managed runtime instance is a Ravi runtime environment provisioned or governed
by Console for a bounded customer scope. It MAY be backed by a long-lived VM,
container host, dedicated host, customer VPC appliance, or other managed
installation. It MAY maintain local-first state such as session cache, workspace
files, task runner state, artifact staging, and provider session continuity.

Managed runtime instances MUST be governed by Console:

- instance identity MUST be distinct from user, agent, session, and lease
  identity;
- instance tokens MUST authenticate the installation only and MUST NOT grant
  organization-wide authority;
- session leases MUST authorize specific runtime work inside the instance;
- tool, command, channel, artifact, task, CRM, provider, and outbound actions
  MUST be checked through delegated capability grants or online Console policy;
- cloud-owned data such as billing, entitlements, provider secrets, channel host
  credentials, managed runtime leases, and organization policy MUST remain
  Console-owned;
- accepted runtime events, traces, sync events, and billing facts MUST flow back
  through the Runtime Data Plane.

Long-lived sessions SHOULD survive provider restarts, sandbox cleanup, managed
instance restarts, and host migration when the provider supports resume or when
Console can reconstruct the session from canonical Ravi state. Long-lived
session identity MUST be Ravi-owned session identity, not a provider-native
thread id, host id, sandbox id, or display name.

## Governed Feature Surface

Managed runtime instances MAY expose the broader Ravi feature set, including
tasks, cron, triggers, artifacts, skills, specs, contacts, CRM, channels,
approvals, and dynamic tools, only when each feature is governed by explicit
capabilities and audit.

The runtime MUST distinguish:

- control authority: Console policy, organization membership, project access,
  entitlements, quotas, and secret custody;
- instance authority: installation identity, heartbeat, bounded local state,
  local cache, runner lifecycle, and sandbox dispatch;
- session authority: a specific Ravi session or task turn;
- action authority: one approved tool, command, outbound message, provider call,
  artifact write, sync event, or egress decision.

An instance MUST NOT infer permission from local possession of data, local file
paths, local SQLite rows, channel ids, provider session ids, or sandbox-local
metadata. Those values are provenance and execution context, not authorization.

## Runtime Event Contract

Managed runtime MUST preserve the canonical Ravi runtime event vocabulary:

- `thread.started`
- `turn.started`
- `item.started`
- `item.completed`
- `text.delta`
- `status`
- `assistant.message`
- `tool.started`
- `tool.completed`
- `approval.requested`
- `approval.resolved`
- `turn.interrupted`
- `turn.failed`
- `turn.complete`

Provider-native events MAY be retained as redacted diagnostic payloads, but
product logic MUST consume canonical events.

The managed runtime MUST NOT invent a separate cloud-only event graph.

## Security Invariants

Managed runtime is enterprise infrastructure. Security is part of the product
contract, not an implementation detail.

- Sandboxes MUST be isolated from each other at the VM boundary.
- Host admin APIs MUST NOT be exposed as public unauthenticated surfaces.
- Host control channels MUST use mTLS, WireGuard/Tailscale, Cloudflare Access
  service tokens, or an equivalent mutually authenticated private boundary.
- Console MUST NOT send long-lived provider credentials to a sandbox.
- Sandboxes SHOULD receive short-lived scoped credentials or call a Console
  broker for privileged provider actions.
- Raw provider API keys, WorkOS tokens, Omni keys, GitHub tokens, WhatsApp
  credentials, and customer secrets MUST NOT appear in logs, traces, event
  payloads, shell history, process args, or product UI diagnostics.
- Hostd MUST run as a non-root service where feasible and use the minimum Linux
  capabilities needed for KVM, networking, cgroups, and jailer operations.
- Every sandbox MUST have explicit CPU, memory, disk, wall-clock, network, and
  output limits.
- Network egress MUST be policy-controlled before customer workloads run.
- Lease revocation MUST stop provider execution and destroy or quarantine the
  sandbox.

## Relationship To Channels

Console Channels are not managed runtimes.

Omni WhatsApp instances remain channel infrastructure. They may feed managed
runtime sessions later, but channel credentials and runtime execution credentials
MUST stay separated.

The first WhatsApp channel host may live beside early runtime experiments during
bootstrap, but the product model MUST treat them as separate domains:

- `console/channels` owns WhatsApp instance lifecycle and per-instance Omni API
  keys.
- `console/managed-runtime` owns agent sandbox execution and runtime leases.

## Relationship To Ravi Control And Connections

A managed runtime instance is one `managed` installation in Ravi Control and
uses the `private_ravi_sdk` connection adapter. It does not depend on Agent
Inbox, Ravi Mail, organization NATS, or the public relay because
runtime-control already shares a private host boundary with the guest.

A managed runtime instance MAY later enroll as a Ravi relay installation when
its workload requires a shared remote-control path or when Console must use the
same transport as an installation outside managed infrastructure.

That enrollment MUST be bound to the instance/installation principal, its
single organization binding, current resource grants, a versioned
least-privilege method/action policy, and an
independent credential lifecycle. Provider placement or runtime ownership MUST
NOT grant organization-wide administration or bypass project/action policy.

Managed and linked Ravi installations use the product identity, dual
authorization, operation, activity, and failure contracts in
`console/ravi-control`. Both retain private local state and MAY retain local
private NATS as an implementation detail. Agent Inbox and Ravi Mail remain
separate products and are not Ravi Control fallbacks or dependencies.

The long-lived relay MUST remain independent from hostd, Deck, and Firecracker.
Stopping or draining the execution driver MUST NOT disconnect ordinary local
Ravi installations. The `private_ravi_sdk` and future `remote_relay` adapters
MUST preserve the same Ravi-owned authorization, agent, session, event, and
audit contracts; neither creates a Codex-specific product branch.

## Relationship To Billing

Every managed runtime lease SHOULD emit billing-ready usage facts:

- requested CPU and memory;
- wall-clock duration;
- active provider duration;
- provider token usage when available;
- storage and artifact output size;
- network egress when measured;
- runtime provider and model;
- organization, project, agent, and session references.

Billing policy lives in `console/billing`, but managed runtime MUST produce the
metering facts needed to charge per action, per tool, per runtime minute, or per
managed agent package.

## Managed Ravi P0 Scope

Managed Ravi P0 is the current delivery. It is an allowlisted internal preview
that proves the complete one-click product path:

- one dedicated KVM host and production-shaped Firecracker containment;
- one runtime-control/hostd deployment;
- the existing generated Ravi Deck SDK as the only Deck integration;
- one immutable Codex-only Ravi appliance image line;
- one persistent Ravi installation per managed instance/microVM;
- one initial agent and primary Ravi session;
- asynchronous one-click create and full start/stop/restart/retry/delete
  lifecycle in Console;
- private `@ravi-os/sdk` canonical chat ingress, history, chat/session streams,
  and interrupt;
- persistence, backup/restore, reconciliation, audit, telemetry, capacity,
  security negatives, remote E2E, and rollback evidence.

P0 does not require Agent Inbox, agent-to-agent communication, centralized
NATS/JetStream, public relay, multiple providers, Channels/Omni inside the VM,
multi-region HA, or customer-supplied images.

The exhaustive mandatory gates, measured targets, rejection conditions, and
evidence rules live in `console/managed-runtime/readiness`.

## Acceptance Criteria

- A reader can tell that managed runtime is proprietary Console/cloud policy,
  not open-source `ravi.bot` core.
- Provider selection remains `claude`, `codex`, `pi`, etc.; cloud is placement,
  not a provider.
- A managed runtime lease can be represented without exposing secrets in
  browser payloads, logs, traces, or product tables.
- A host can report health and capacity without receiving organization-wide
  authority.
- A sandbox can execute one lease and emit canonical runtime events.
- A managed runtime instance can represent one long-lived Ravi session without
  becoming the owner of Console policy or cloud-owned secrets.
- A governed tool or command can be allowed or denied from Console-controlled
  authority before execution.
- Billing can later charge for runtime activity without rewriting lease/session
  identity.
- Hostd/runtime-control consumes the existing generated Ravi Deck SDK rather
  than rebuilding its client or lifecycle model in Console.
- Runtime-control consumes `@ravi-os/sdk` for canonical chat/message ingress,
  session state, history, chat/session streaming, and governed controls. Human
  chat MUST NOT use `sessions.send`.
- One authorized user can create one Codex-only managed Ravi in one primary
  Console action, talk to it, reload its history, operate its lifecycle, and
  delete it without host knowledge.
- One managed instance is one persistent Ravi installation in one Firecracker
  microVM for P0.
- Agent Inbox, agent-to-agent communication, centralized NATS, and the relay are
  not P0 dependencies.
- A Ravi-owned connection abstraction supports `private_ravi_sdk` now and a
  future `remote_relay` without changing organization/session authority.
- Managed Runtime follows `console/ravi-control` for installation identity,
  chat, access, operations, connections, activity, and final readiness.
- Every criterion in `console/managed-runtime/readiness` has accepted,
  versioned evidence before P0 is declared done.
