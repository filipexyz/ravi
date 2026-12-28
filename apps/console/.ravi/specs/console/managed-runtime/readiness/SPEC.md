---
id: console/managed-runtime/readiness
title: "Managed Ravi Roadmap And Readiness"
kind: feature
domain: console
capability: managed-runtime
feature: readiness
tags:
  - managed-runtime
  - codex
  - deck
  - firecracker
  - sdk
  - readiness
owners:
  - ravi-console
status: draft
normative: true
---

# Managed Ravi Roadmap And Readiness

## Decision Snapshot

This specification governs the managed-infrastructure substrate now consumed by
`console/ravi-control`. Managed Ravi P0 remains the accepted foundation for
managed installations; the active end-to-end product delivery and final gates
live in `console/ravi-control/readiness`.

P0 creates one persistent Ravi installation inside one Firecracker microVM,
provisions it from Console through the existing generated Ravi Deck SDK, and
controls it through the existing `@ravi-os/sdk` HTTP and SSE surfaces.

The first provider is Codex only.

The following capabilities are explicitly outside the P0 critical path:

- Agent Inbox and durable asynchronous cloud delivery;
- agent-to-agent communication;
- organization-wide NATS or JetStream;
- the public outbound WSS relay;
- providers other than Codex;
- multi-region placement, active-active runtime HA, and customer images;
- WhatsApp, Omni, or other channel credentials inside the managed instance.

The relay remains a required later delivery. P0 MUST introduce a Ravi-owned
connection abstraction so the current private SDK connection and a future
remote relay can implement the same Console session-control contract.

## Final Objective

An authorized organization member can create a governed installation from
Ravi Control in one action, wait for it to become ready, talk canonically to its
initial agent, see the response and history live, operate its lifecycle, and
remove it without knowing about Firecracker, Deck, host networking, context
keys, or provider bootstrap.

Console remains authoritative for organization identity, access, desired state,
audit, entitlement, placement policy, and safe product projections. The managed
Ravi remains authoritative for its local runtime, sessions, files, local NATS,
and provider execution. Deck remains a private host-local VM driver.

## Canonical Topology

```text
Browser
  -> authenticated Console UI/API
  -> managed instance desired state + operation ledger

dedicated runtime host
  -> ravi-runtime-control / hostd
     -> outbound Console claim/report/reconcile API
     -> generated @rbbt-ai/ravi-deck-sdk over loopback
        -> Deck gateway
        -> Firecracker + jailer
        -> one persistent Ravi microVM
     -> @ravi-os/sdk over the private guest-control network
        -> canonical chats.ensure / chats.messages.create / chats.read
        -> chat and session streams
        -> interrupt / steer / rollback / reset when granted

Future
  -> the same Console connection contract
  -> remote outbound relay adapter for non-managed Ravi installations
```

Vercel MUST NOT call a guest microVM, Deck gateway, KVM socket, or host-local
admin API directly. The dedicated runtime-control process owns those private
connections. The browser MUST NOT receive a Deck `dctx_*` key, Ravi `rctx_*`
key, provider credential, bootstrap token, private guest address, or VM socket.

## Product Identity

P0 uses distinct Ravi-owned identities:

```text
organization
  -> project nullable
  -> managed runtime instance
     -> Deck VM provenance
     -> Ravi installation identity
     -> initial agent
     -> Ravi session
     -> lifecycle/provisioning operations
```

One P0 managed runtime instance maps to exactly one persistent Ravi installation
and exactly one Firecracker microVM at a time. A replacement VM MAY assume the
same managed-instance identity only through an audited restore or migration
operation. Deck VM ids, guest addresses, provider thread ids, and context keys
MUST NOT become product identity.

The initial Ravi MAY contain multiple local agents later, but P0 provisions one
initial agent and one primary session. Agent-to-agent communication is not a P0
acceptance condition.

## SDK Boundaries

### Ravi Deck SDK

Hostd/runtime-control MUST consume the generated Ravi Deck SDK. It MUST NOT
duplicate the Deck HTTP client, shell out to user-controlled commands, or write
Deck's database directly.

The user-facing instance display name is not a Deck identifier. Runtime-control
MUST derive a deterministic, lowercase Deck VM name that satisfies the generated
Deck contract, remains unique per managed-instance id, and never requires the
Console UI or API to expose infrastructure naming restrictions to the user.

The existing SDK is the starting contract:

- `host.status` and `host.doctor` for host readiness;
- `images.*` and `templates.*` for immutable appliance materialization;
- `vms.create`, `vms.start`, `vms.show`, `vms.stop`, and `vms.destroy` for
  lifecycle;
- `vms.bootstrapRavi` and `vms.installCodex` only for image-building or lab
  preparation, not per-customer mutable production bootstrap.

P0 MAY extend the generated Deck command registry where lifecycle semantics are
insufficient. In particular, `destroy` MUST prove process, jailer, cgroup,
network, disk, credentials, and capacity cleanup; marking a database record
destroyed is not enough. Every extension MUST be generated into the SDK and
covered by registry/OpenAPI/client drift checks.

### Ravi SDK

Runtime-control MUST use `@ravi-os/sdk` instead of inventing a managed-runtime
command protocol.

P0 requires:

- canonical chat ensure, message create, and chat read for actor-attributed
  user messages and history;
- `sessions.list` and `sessions.read` for runtime/session diagnostics only;
- `stream.chat` and `stream.session` for live canonical chat and runtime events;
- `sessions.runtime.interrupt` for the first mutating runtime control;
- `sessions.runtime.steer`, `sessions.runtime.rollback`, and `sessions.reset`
  MAY be exposed after their permissions and UI are accepted.

The Ravi gateway MUST be reachable only from the private host/guest control
boundary. Runtime-control uses one independently revocable, narrow `rctx_*`
child context per managed instance or shorter-lived operation. It MUST NOT use
or store the instance's bootstrap admin context.

The persistent controller context is an authority root, not a session reader.
It contains only `execute:group:self` plus the exact
`mutate:ravi-control.installation:<instanceId>` capability. Lifecycle
readiness MUST validate that context through `self.whoami` only. Session,
canonical chat, stream, and interrupt methods MUST run through the short-lived
operation contexts issued by local Ravi; readiness MUST NOT widen the
persistent controller context or call `sessions.list` with it.

### Connection Abstraction

Console product code MUST address a Ravi-owned connection contract, not a Deck,
private-IP, SSE, or relay implementation directly. At minimum it represents:

```text
describe instance runtime
list/read sessions
send prompt
subscribe to session events
interrupt active turn
report connection health
close/revoke connection
```

The P0 adapter is `private_ravi_sdk`. A later adapter is `remote_relay`. The
adapter selection MUST NOT change organization authorization, session identity,
audit semantics, or Console UI contracts.

## Roadmap

The stages below are dependency ordered. Planning and delivery are measured
separately in the published roadmap.

### `foundation_authority`

Outcome: Managed instance, organization, project, installation, agent, session,
operation, host, and VM provenance are distinct and auditable.

Exit gate: schema, authorization matrix, desired-state transitions, safe error
taxonomy, and Console/host/guest authority boundaries are complete.

### `ravi_appliance_p0a`

Outcome: one immutable Codex-only Ravi appliance boots without baked identity or
secrets and completes a one-time, fail-closed first boot.

Exit gate: image provenance, first-boot bootstrap, unique identity, Codex
preflight, Ravi daemon/gateway readiness, persistent state mount, and image
hygiene tests pass.

### `deck_orchestration_p0b`

Outcome: runtime-control uses the generated Deck SDK to create, start, inspect,
stop, destroy, and reconcile a persistent Ravi microVM under production-shaped
Firecracker containment.

Exit gate: idempotency, capacity admission, jailer/cgroup/netns/firewall,
cleanup, crash reconciliation, and SDK drift tests pass.

### `console_one_click_p0c`

Outcome: an authorized user creates and operates a managed Ravi from Console
without host or VM knowledge.

Exit gate: create, status, start, stop, restart, retry, and delete operations are
authorized, asynchronous, idempotent, audited, and represented by clear state.

### `ravi_sdk_chat_p0d`

Outcome: an authorized user opens a canonical Ravi chat in Console, creates one
actor-attributed message, receives canonical chat/runtime events live, reloads
history, and interrupts a turn.

Exit gate: private SDK auth, session mapping, SSE resume, duplicate prevention,
history continuity, revocation, and negative authorization tests pass.

The Console-to-runtime path for this stage is a durable operation ledger, not a
browser-to-guest connection and not Agent Inbox. `chat_message_create`,
`chat_sync`, `session_sync`, and `turn_interrupt` operations are authorized and
persisted by Console, claimed outbound by runtime-control, executed through the
generated `@ravi-os/sdk`, and reported back with monotonic state. Message,
response, and runtime-event content MUST be encrypted at rest with
organization/installation/chat/session/operation-bound authenticated
encryption; safe operational columns MUST never contain that content.

Runtime-control MUST open the canonical Ravi chat and session streams before or
atomically with message creation, dispatch the resulting turn without holding a
second long-lived SDK wait call, checkpoint bounded event batches while the
operation claim remains valid, and terminalize the operation from the canonical
`turn.complete`, `turn.failed`, or `turn.interrupted` runtime event before
reconciling canonical chat plus session state. An interrupted message operation
MUST become `cancelled`; both it and the interrupt operation MUST leave the
ledger terminal. Every `turn_interrupt` MUST persist the exact active
`chat_message_create` operation id it targets. Historical `prompt_send` ids MAY
be accepted only for pre-migration operations. A successful interrupt MUST
atomically cancel only that target in Console and abort the same in-memory
operation when it is still owned by the current runtime-control process; it
MUST NOT cancel a newer turn. The matching local worker MAY report that same
interrupted cancellation after Console has already terminalized the target;
Console MUST acknowledge this exact terminal replay idempotently rather than
emit an operational failure. Console MUST expose a resumable, authorized event
stream whose cursor is a Console event id or monotonic sequence. Reconnect and
browser reload MUST reconstruct the same history without replaying a message.
Polling MAY be used only as a bounded fallback when a stream connection is
unavailable.

Every Ravi SDK request, including consumption of the HTTP response body, MUST
have a bounded deadline and response-size limit. History reconciliation MUST
request only a recent bounded window and MUST fail the command with a stable
safe code when the gateway exceeds either bound. A timed-out or oversized
`session_sync` MUST become terminal and release the session for a later retry;
it MUST NOT leave the Console composer blocked or keep a command claim alive
through heartbeats indefinitely.

An expired in-flight prompt remains non-replayable because delivery is
uncertain. Console MUST atomically mark that command failed with
`managed_runtime_prompt_delivery_uncertain`, update an otherwise-uncontended
active session to a terminal failed projection, and audit the recovery. The
same reconciliation MUST repair legacy active-session drift from an already
terminal uncertain prompt without overriding a newer command or an active
claim.

The private controller context is operational state, not bootstrap state.
Bootstrap and rotation MUST grant the controller the narrow
`read:sessions.runtime:interrupt` capability and
`modify:session:managed-ravi` relation in addition to session execution and
access to the primary `managed-ravi` session. The modify relation is required
because runtime controls intentionally mask unauthorized session mutation as
not found. They MUST NOT grant wildcard session access or modification.
Runtime-control MUST validate this authority with a real SDK interrupt before
considering the private connection operational.
Runtime-control MUST rotate it before expiry through an independently
authorized guest operation, atomically replace local credential custody,
validate the replacement, and revoke the previous context. Expired or missing
controller credentials MUST fail closed and MUST NOT be repaired by exposing
the appliance bootstrap administrator.

A claimed, admin-audited system `rotate_controller` recovery MAY reconstruct a
missing/stale private connection or repair drift between the opaque credential
reference last recorded by Console and the current root-owned host credential.
This exception requires the exact active instance/host/image/VM/Deck bindings,
a live operation lease on that host, no explicitly revoked connection, a
short-lived signed rotation package bound to the current context id reported by
runtime-control, and guest-side replacement plus revocation. The issuance audit
MUST record the recovery mode using only opaque credential references. Restore,
user operations, revoked connections, and ordinary lifecycle paths MUST
continue requiring exact recorded credential authority and MUST NOT use this
exception.

### `runtime_operations_p0e`

Outcome: the first internal managed Ravi can run continuously with measured
capacity, recovery, telemetry, backups, upgrade/rollback, and operator runbooks.

Exit gate: canary, load, lifecycle soak, backup/restore, host/guest restart,
incident, rollback, and second-operator drills pass.

### `remote_relay_p1`

Outcome: the same governed Console session-control contract reaches linked Ravi
installations that are not on the managed host through an outbound relay.

Exit gate: the dedicated relay specs pass without changing P0 instance/session
identity or exposing a local listener. Agent Inbox and agent-to-agent delivery
remain separate future decisions.

## Managed Ravi P0 Definition Of Done

Managed Ravi P0 is done only when every mandatory criterion below has accepted
evidence from the production-shaped dedicated host. Local mocks, process-only
drivers, schema tests, and manual screenshots are supporting evidence, not a
substitute for the remote end-to-end scenario.

### 1. User Outcome

- An authorized organization member can create a managed Ravi with one primary
  action using documented defaults.
- The only mandatory user inputs are organization context and display name.
  Project, size preset, Ravi App/template, and initial agent name MAY default or
  be optional.
- Provider is fixed to Codex in P0 and is not presented as a fake provider
  choice.
- Console immediately creates a durable operation and returns control while
  provisioning continues asynchronously.
- The instance presents one understandable lifecycle state plus bounded phase,
  progress, timestamps, and a safe actionable error when relevant.
- A failed instance shows the safe failure code, failed operation action and
  id, phase, completion time, retryability guidance, and a copyable operation
  reference without exposing Deck responses, host paths, private addresses,
  or credentials. A generic label such as `Control failed` alone is not
  accepted diagnostics.
- When ready, the user can open the initial agent, send a prompt, watch its live
  response, reload the page, and read the same history.
- The same surface provides start, stop, restart, backup, restore, retry when
  safe, and delete with explicit confirmation for destructive state loss.
- No successful path requires SSH, shell commands, Deck CLI, VM ids, private
  addresses, context keys, or manual database changes.

### 2. Authorization And Tenancy

- Every create/read/control/chat/delete request resolves actor, organization,
  optional project, instance, agent, and session before side effects.
- Organization membership alone does not bypass project-scoped access when the
  instance belongs to a project.
- Read and operate permissions are distinct. Start/stop/restart/delete, prompt
  send, and interrupt each have an explicit action decision.
- Runtime-control receives a signed, audience-bound operation or controller
  credential with instance scope and short TTL; it never receives a user's
  browser session cookie as service authority.
- Deck receives only host-local driver authority and no user, membership,
  billing, or organization credential.
- The guest receives only its installation/bootstrap identity and narrow Ravi
  controller context. It cannot administer its organization in Console.
- Cross-organization and cross-project read, stream, prompt, lifecycle, restore,
  and delete attempts fail closed without revealing instance existence or host
  metadata.
- Membership removal and instance-controller revocation prevent new operations
  immediately and terminate live control access within 10 seconds at p95.

### 3. Desired State And Idempotency

- Instance desired state and observed state are stored separately.
- Every mutation has an idempotency key and one durable operation record.
- Retrying create with the same key does not create a second VM, installation,
  initial agent, or credential.
- Runtime-control claims operations with a lease and renews it continuously at
  an interval shorter than half the claim TTL, including while a Deck or guest
  call is waiting. Heartbeat and phase reports are serialized, preserve the
  latest monotonic phase/progress, and cannot race a terminal report. Truly
  abandoned claims are safely resumed or requeued. Composite lifecycle actions
  MUST keep nested substeps inside the parent operation's current progress
  interval; a restore invoking controller rotation MUST NOT restart progress at
  the standalone rotation baseline.
- Concurrent contradictory operations are serialized or rejected with a stable
  conflict code.
- Reconciliation repairs Console/Deck/guest drift without relying on an
  operator remembering the original command.
- Terminal operations cannot silently return to a non-terminal state.
- A failed operation preserves safe diagnostics and a deterministic retry or
  rollback decision.
- Retry persists the latest failed retryable action and canonical source
  operation id instead of treating every failure as create. A partially applied
  restore resumes only when Deck proves the replacement belongs to that exact
  source operation and backup; it MUST NOT replace the VM a second time.
- Generated Deck SDK errors MUST preserve a bounded provider code from the
  typed error body. Runtime-control MUST classify `managed_vm_not_found` as
  the expected create precondition whether the SDK exposes it at the top level
  or under `body.error`, `body.reason`, `body.code`, or a safe code-shaped
  `body.message`; it MUST NOT collapse this condition into a generic control
  failure.

### 4. Ravi Appliance And First Boot

- The runtime image is immutable, content-addressed, versioned, and linked to
  source revision, Ravi version, Codex CLI version, kernel, rootfs, build time,
  and security scan result.
- The logical image digest and provenance include the exact bootstrap Ed25519
  public-key digest, and image construction fails when the supplied trust root
  differs from the declared material.
- The image contains no Console token, Deck token, `rctx_*`, Codex credential,
  SSH private key, customer data, machine id, persistent host key, or reusable
  installation identity.
- The content-addressed base image is never mutated. Each instance receives a
  disposable writable rootfs copy or overlay for machine/SSH identity plus
  separate persistent Ravi state; neither changes the registered base digest.
- First boot uses a single-use bootstrap credential scoped to one instance,
  image, VM, host, and expiry of at most 10 minutes.
- The P0 bootstrap document uses
  `ravi.managed-appliance.bootstrap/v1`, carries no Ravi context key, and is
  authenticated before any installation identity, local database, NATS, Ravi,
  or Codex process is created.
- Systemd MUST mount and require both persistent state and the encrypted
  bootstrap volume before invoking first boot. A `nofail` mount race MUST NOT
  be observable as `bootstrap_missing` when valid media is attached.
- Controller TTL is represented canonically in seconds, is aligned to whole
  minutes, and is bounded by the Ravi context contract. Conversion to CLI
  duration syntax MUST be exact rather than rounded.
- The signed bootstrap contains only a SHA-256 hash of a separate random
  controller claim token. First boot stores the narrow controller credential
  and claim metadata on encrypted persistent state with mode `0600`; it never
  copies the plaintext token into the guest.
- After full readiness, a host-only endpoint compares the presented token in
  constant time, returns the controller credential exactly once, and deletes
  both credential and claim metadata before responding. Wrong tokens do not
  consume the claim; expired and replayed claims fail closed.
- Replaying the bootstrap credential fails.
- First boot generates unique machine, SSH, Ravi installation, local database,
  and controller identities before reporting ready.
- Ravi state and workspace live on an explicitly managed persistent volume;
  immutable image files remain read-only.
- Ravi daemon, local NATS, SDK gateway, and initial agent start under supervised
  services and restart according to a bounded policy.
- Codex CLI is installed in the image, but Codex authentication is injected or
  brokered after authorization and never baked into the image.
- Readiness is false until Codex credential health, Ravi daemon health, SDK
  context check, initial session access, persistence mount, and clock skew pass.
- Clock skew fallback MUST use an HTTPS endpoint allowed by the declared guest
  egress policy. Readiness MUST NOT require a separate UDP/NTP exception.
- Every external readiness command and resolver probe MUST have a bounded
  timeout. In particular, an unavailable DNS, `timedatectl`, D-Bus, block-device,
  or provider-health path MUST fail closed instead of blocking the readiness
  unit or exhausting the Deck start deadline.
- The guest starts a private host-only readiness gate after the Ravi service is
  supervised. Before all checks pass, `/health` returns `503` with only a stable
  readiness code, the current safe check name, and safe failed-check names.
  It MUST NOT expose command output, addresses, credentials, paths, or raw check
  details. Controller claim and rotation remain unavailable until readiness is
  positive.
- Deck start MUST require a positive readiness projection in addition to Ravi
  SDK health; an open SDK port or a reachable negative diagnostic gate alone is
  not terminal readiness. Runtime-control SHOULD preserve the safe failed-check
  code when Deck reaches its start deadline.
- First-boot failure is fail-closed and never leaves the guest advertised as
  ready.
- A transient `readiness_failed` status does not invalidate a successfully
  provisioned installation. A later boot retries supervised services and
  readiness without consuming another bootstrap grant or creating new Ravi
  identity. A provisioning `failed` status remains fail-closed.
- Missing, expired, image/VM/host/instance-mismatched, tampered, and replayed
  bootstrap inputs produce stable safe failure codes and remain available for
  bounded operator diagnosis instead of being marked consumed.
- Every boot, including an already-provisioned reboot, recreates required
  volatile runtime directories and validates the persistent state binding
  before systemd starts NATS or Ravi.

### 5. Firecracker And Host Isolation

- Customer-shaped execution uses Firecracker through jailer, not a raw
  Firecracker process in the operator session.
- Every VM has a unique uid/gid, cgroup v2 subtree, network namespace, TAP,
  firewall policy, rootfs/overlay, persistent volume attachment, and API socket.
- CPU, memory, disk, pids, network egress, log volume, and restart limits are
  enforced from a declared size preset.
- Guest-to-host traffic is denied by default except the explicit private control
  and required infrastructure endpoints.
- Guest-to-guest traffic is denied by default.
- Host metadata, Docker socket, KVM device, Deck gateway, host filesystem, and
  other VM control sockets are unavailable inside the guest.
- Runtime-control and Deck run as separate least-privilege services. Deck stays
  loopback/private and requires a narrow `dctx_*` credential.
- Capacity admission reserves resources before create/start and rejects work
  beyond declared safe capacity.
- Stop and destroy independently verify process, jailer, cgroup, network, disk,
  credential, and capacity cleanup. Failure quarantines the instance/host.

### 6. Deck SDK Integration

- Runtime-control imports the generated Ravi Deck SDK and uses its typed HTTP
  transport. No Console-owned duplicate Deck REST client exists.
- Gateway registry, OpenAPI, schemas, generated client, and checked-in SDK have
  zero drift in CI.
- Host readiness is checked before placement.
- Image/template/VM refs returned by Deck are stored only as provenance and
  never exposed as customer authority.
- Lifecycle calls use bounded timeouts, typed errors, retry classification, and
  correlation ids.
- The executable E2E snapshots existing Deck inventory and capacity as its
  baseline, tracks only the uniquely named ephemeral instance it creates, and
  requires exact restoration of that baseline after delete. It MUST NOT assume
  a multi-purpose host is empty or modify unrelated running, stopped,
  historical, or quarantined VM records.
- The SDK contract exposes enough observed state for reconciliation after
  runtime-control, Deck, or host restart.
- Any strengthened destroy/bootstrap/readiness command is added to the Deck
  registry and regenerated, not patched into Console alone.

### 7. Ravi SDK Integration

- Runtime-control imports `@ravi-os/sdk` and its stream client. It does not shell
  out to `ravi`, read the guest SQLite database, or consume guest NATS directly.
- The guest SDK gateway is bound only to the private control boundary and is
  not internet-reachable.
- One narrow child `rctx_*` context grants only the selected instance/session
  methods and expires or rotates according to policy.
- Runtime-control stores that child context only in its root-local credential
  store, erases the one-time claim token after exchange, and reports only an
  opaque `cred_*` reference to Console.
- Admin context keys never leave bootstrap custody and are never stored in
  browser payloads, product rows, logs, traces, process args, or VM images.
- Canonical chat ensure/message create/read, `sessions.read`, `sessions.list`,
  `stream.chat`, `stream.session`, and `sessions.runtime.interrupt` pass
  against a real managed Ravi.
- Human chat code contains no `sessions.send` call and creates no
  `[System] Inform` envelope.
- The executable production readiness harness creates messages only through
  `/ravi-control/instances/:instanceId/chat/messages`, reloads history through
  the canonical chat aggregate, and uses the canonical `chat/sync` and
  `chat/interrupt` mutations. It MUST NOT enqueue `prompt_send`, `session_sync`,
  or `turn_interrupt` through the legacy managed-session command route. The
  managed-session ledger MAY be read only to observe operation terminality and
  bounded runtime events.
- The same readiness run proves an unauthenticated canonical chat read is
  rejected, the exact binding and agent response survive stop/start,
  runtime-control restart, Deck restart, backup/restore, and browser-style
  reloads, and the chat aggregate is unavailable after verified deletion.
- Session streams preserve canonical Ravi event names and sequence. Console does
  not invent a second cloud-only event graph.
- Stream reconnect resumes from a bounded cursor or reconstructs safe state
  without sending the user prompt twice.
- Provider-native Codex ids remain diagnostic metadata and never replace Ravi
  agent/session/turn identity.
- Revoking the controller context closes or invalidates new SDK operations and
  streams without revoking unrelated instances.

### 8. Console Chat And Control UX

- The chat surface renders submitted, queued/running, streaming, completed,
  interrupted, and failed turn states.
- Optimistic user messages reconcile with the canonical Ravi history and do not
  duplicate after reconnect or reload.
- Text deltas are bounded and assembled without reordering.
- Tool and approval events are represented safely; raw secrets and unbounded
  tool payloads are not rendered.
- Sending is disabled or clearly rejected while the instance is stopped,
  provisioning, degraded beyond control, deleting, or deleted.
- Interrupt is available only for an active turn and reports its terminal
  result.
- Lifecycle controls cannot overlap incoherently with active prompts; the UI
  communicates whether a stop drains or interrupts work.
- Browser refresh and a second authorized browser can reconstruct current state
  from server/instance truth rather than local UI memory.
- Accessibility, keyboard operation, mobile layout, empty, loading, reconnect,
  and error states pass the Console UI baseline.

### 9. Persistence, Backup, Restore, And Delete

- Clean stop/start, guest reboot, daemon restart, and runtime-control restart
  preserve instance identity, initial agent, session history, and configured
  local state.
- Persistent state is encrypted at rest and is not stored in the immutable
  rootfs layer.
- A backup requested while stopped snapshots the closed encrypted state
  container. A backup requested while ready performs a controlled stop,
  snapshots the closed state, and returns the same instance to ready before the
  operation succeeds. Failure to resume is a failed backup operation with safe
  recovery guidance, not a successful backup with a degraded instance.
- Snapshot/backup has a Console operation-derived opaque `backupRef`, exact
  organization/instance ownership, source VM, image, schema, size, timestamp,
  and SHA-256 provenance. Console exposes only this bounded metadata; encrypted
  state bytes, the LUKS key, and controller credentials remain in root-only host
  custody.
- Restore accepts only a completed backup recorded by the same instance's
  operation ledger and only while the instance is stopped. A syntactically
  valid foreign, deleted, incomplete, or unknown backup reference fails without
  revealing another instance or organization.
- Restore creates a replacement Deck VM id and generation while retaining the
  Ravi managed-instance, installation, initial agent, and session identities.
  The replacement uses a fresh writable rootfs, machine id, SSH host key,
  network allocation, blank bootstrap medium, and patched instance/VM/provider
  bindings. It MUST NOT replay the original first-boot grant.
- Runtime-control restores its matching private controller credential only long
  enough to validate the replacement, then rotates the guest controller,
  validates the replacement credential, and revokes the pre-restore context
  before restore succeeds. The restored instance finishes stopped and reports
  the replacement VM/generation only as bounded provenance.
- If recovery resumes after the replacement VM already exists and the current
  host credential no longer matches the restored guest, runtime-control MUST
  consult only the private credential snapshot named by the VM's exact
  `restoredFromBackupRef`. It MUST validate that credential through the private
  Ravi SDK before adopting it, immediately rotate it through a signed grant,
  and never search unrelated backups or expose context material.
- An expired, unclaimed rotation grant from a prior terminal operation MUST NOT
  permanently block a later audited recovery. Runtime-control may erase only
  the local `grant_issued` checkpoint after its signed grant has expired; any
  prepared, claimed, persisted, or acknowledged phase remains fail-closed and
  resumable under its original binding.
- The guest may replace an expired rotation checkpoint only when it is still in
  `authorized`, both grant and claim windows have expired, and no temporary
  admin context or replacement credential has been created. Once any guest
  side effect exists, a different grant MUST receive `controller_rotation_pending`
  until the original operation is safely resumed or explicitly recovered.
- Backup and restore are idempotent across runtime-control and Deck restarts.
  Partial copies, unverifiable checksums, ambiguous generations, or incomplete
  credential rotation fail closed and retain enough root-only evidence for
  bounded recovery.
- P0 declares and validates an internal-preview target of RPO at most 1 hour and
  RTO at most 4 hours for host-loss recovery.
- Delete is asynchronous, idempotent, auditable, and moves through deleting to
  deleted only after VM, persistent state, snapshots according to retention,
  controller contexts, bootstrap credentials, and capacity are handled. P0
  retention is zero: deleting an instance cryptographically erases all of its
  host backups and releases their disk reservations before reporting deleted.
- A deleted instance cannot reconnect, accept prompts, or be restored without a
  distinct authorized restore record.

### 10. Provider Credential And Secret Safety

- Codex-only is enforced in API, placement, image support, and UI.
- P0 documents one approved Codex authentication path and its owner, expiry,
  refresh, revocation, and incident behavior before customer use.
- The approved P0 path is a host-local strict Responses API broker modeled on
  OpenAI Codex's `codex-responses-api-proxy`: it accepts only authorized
  Firecracker source addresses, exposes only `POST /v1/responses` plus a
  bounded health probe, strips caller authorization, and injects the provider
  credential only on the host-to-provider request.
- Runtime-control maintains an atomic, root-private broker registry binding one
  guest address to the exact Ravi instance and Deck VM. Stop/delete revoke the
  binding, unknown sources fail closed, and broker logs contain only bounded
  request metadata without prompts, responses, or headers.
- The signed bootstrap binds the guest to one private broker base URL. First
  boot writes a Codex custom Responses provider with `requires_openai_auth =
  false`; no API key, bearer token, or reusable provider credential is written
  to guest state.
- The Deck firewall allows guest traffic to the broker port only through that
  VM's private gateway and keeps all other guest-to-host traffic denied. The
  broker listener is unavailable from public/external interfaces.
- Deck installs and removes an exact per-VM host `INPUT` compatibility rule for
  the private veth, guest address, host-link address, TCP, and broker port. This
  rule preserves the narrow broker path when an independent host firewall such
  as UFW has a default-drop input policy; it never opens the broker on a public
  interface or permits any other guest-to-host traffic.
- Broker health requires a loaded host credential, an active source binding,
  and a successful cached upstream credential probe. New Codex turns fail with
  a stable provider-auth or broker-unavailable code when this boundary is
  unhealthy.
- Provider credentials are never persisted in plaintext in Console product
  tables, Deck state, VM images, logs, traces, shell history, or browser storage.
- Runtime-control and guest receive only the minimum credential material needed
  for the selected provider operation.
- Credential failure produces a stable safe code distinct from VM, SDK, and
  Console authorization failures.
- Revocation or unhealthy credentials prevent new turns without corrupting Ravi
  session history.
- Secret scanning of image, logs, Console payloads, Deck state, and diagnostic
  bundles finds no known test canaries after the end-to-end run.

### 11. Observability And Audit

- One correlation chain links actor, organization, project, instance,
  operation, host, Deck VM provenance, Ravi installation, agent, session, and
  turn without logging credentials.
- Provisioning phases, lifecycle operations, connection health, prompt send,
  stream attach/reconnect, interrupt, backup/restore, and deletion emit bounded
  audit or operational events.
- Console displays last heartbeat, observed state, image/runtime version,
  connection health, current operation, and safe failure reason.
- Metrics cover provisioning duration, ready instances, failed phases, restarts,
  SDK latency/errors, stream connections, Codex turn outcomes, resource
  reservation/use, cleanup failures, and host capacity.
- Sentry or equivalent receives unexpected Console/runtime-control failures with
  safe tags and correlation ids.
- Alerts exist for host offline, stale operation lease, bootstrap replay,
  repeated boot failure, capacity exhaustion, controller auth failure spike,
  cleanup/quarantine, backup failure, and cross-tenant denial anomalies.
- Operator diagnostics never expose raw prompt/body/tool payloads by default.

### 12. Failure And Recovery

- Tests cover Console timeout after operation creation, runtime-control crash
  before/after Deck call, Deck restart, guest boot failure, stale bootstrap,
  guest SDK unavailable, SSE disconnect, Codex failure, host reboot, disk full,
  stop timeout, destroy cleanup failure, and lost heartbeat.
- Each failure converges to a declared state with retry, rollback, quarantine,
  or manual-action semantics.
- Runtime-control restart reconciles every non-terminal operation and VM.
- Host restart restores only instances whose desired state is running and does
  not resurrect stopped/deleted instances.
- A partial create never leaves an untracked running VM.
- A partial delete never reports deleted while recoverable instance authority or
  compute remains active.
- Operator can disable new placement, drain a host, revoke an instance
  controller, and quarantine an image without database surgery.

### 13. Performance And Capacity

- The Console create mutation persists desired state and returns the operation
  within 2 seconds at p95, excluding browser network variance.
- A prebuilt appliance reaches Console `ready` within 180 seconds at p95 on the
  declared P0 host profile.
- Start from a clean stopped state reaches SDK-ready within 60 seconds at p95.
- Stop reaches verified stopped state within 60 seconds at p95 when no forced
  cleanup is required.
- Prompt submission reaches the private Ravi gateway within 2 seconds at p95
  when the instance is ready; model/provider latency is measured separately.
- Session stream reconnect restores a current view within 10 seconds at p95.
- The host passes a load test at 80 percent of declared allocatable CPU, memory,
  and disk without oversubscription beyond the declared policy.
- At least 100 create/start/stop/destroy lifecycle cycles complete with zero
  untracked VM, process, cgroup, network namespace, disk, credential, or capacity
  reservation.
- Limits and test profile are versioned with the evidence; unmeasured capacity
  MUST NOT be advertised.

### 14. Compatibility And Evolution

- Console stores Ravi-owned desired state and safe projections, not raw SDK
  responses as the product model.
- Supported Console, runtime-control, Deck SDK, image, Ravi SDK, Ravi runtime,
  and Codex versions are explicit and checked before placement.
- An incompatible version fails before customer work and produces an actionable
  safe code.
- Image rollout supports canary, drain/restart or explicit migration, and
  rollback to the previous compatible image.
- Database and local-state migrations are forward tested and have an accepted
  rollback or restore plan.
- The `private_ravi_sdk` connection adapter can be replaced by a mock in tests
  and by `remote_relay` later without changing authorization or session ids.
- P0 does not copy proprietary Console policy into Ravi OSS or Deck.

### 15. Release, Remote E2E, And Operations

- Specs, checks, runbooks, threat model, data retention, and rollback are
  approved before implementation is declared ready.
- CI passes focused service, API, authorization, state-machine, SDK-contract,
  UI, security, and migration tests plus repository typecheck/lint/build.
- A remote-only production-shaped E2E creates a new instance through Console,
  observes Deck lifecycle, waits for SDK readiness, sends a unique prompt,
  receives and reloads its answer, interrupts a second turn, restarts the VM,
  confirms history, then deletes and verifies cleanup.
- A second organization runs negative E2E attempts against every read/control
  surface and receives no metadata leakage.
- A 24-hour internal canary survives runtime-control restart, Deck restart,
  guest reboot, one backup, one restore drill, and one credential rotation.
- At least two operators can execute create, incident diagnosis, credential
  revoke, host drain, restore, and rollback from the runbook.
- Product rollout is allowlisted to named internal organizations until security
  review and capacity evidence explicitly advance it.
- Rollback can disable new provisioning and chat control without deleting local
  Ravi state or preventing operators from safely stopping existing instances.

## P0 Acceptance Evidence

Every criterion MUST link to at least one of:

- automated test and source revision;
- remote E2E run id and timestamp;
- load/soak report with declared profile;
- security test or review finding;
- operational drill record;
- screenshot/video only when validating visual behavior, never backend truth.

Evidence MUST identify environment, Console revision, runtime-control revision,
Deck SDK registry hash, image digest, Ravi SDK/runtime version, Codex version,
host profile, and result. A percentage without linked evidence is planning
metadata, not acceptance.

## Terminal Rejection Conditions

P0 MUST NOT advance to customer traffic when any of these is true:

- browser or public internet can reach Deck or the guest Ravi gateway directly;
- a cross-organization action succeeds or leaks instance existence/metadata;
- an image, snapshot, log, trace, product row, or browser payload contains a
  reusable provider, Deck, Console, bootstrap, or Ravi admin credential;
- Firecracker runs without the accepted isolation boundary;
- create/delete can leave untracked compute or persistent customer state;
- lifecycle retry creates duplicate VMs/installations/agents/sessions;
- history is lost on clean restart or prompts duplicate on reconnect;
- runtime-control cannot reconcile after its own or Deck's restart;
- capacity, cleanup, backup/restore, revocation, or rollback remains unmeasured;
- the E2E depends on manual SSH/database repair;
- a process-smoke or mock is presented as proof of tenant isolation.

## Definition Of Done

This capability is ready when the roadmap, stage status, planning percentages,
delivery percentages, and linked acceptance evidence agree; every mandatory P0
criterion passes; the remote E2E and 24-hour canary pass; no critical/high
security finding remains open; and the Console planning canvas reflects the
same source revision and current stage.
