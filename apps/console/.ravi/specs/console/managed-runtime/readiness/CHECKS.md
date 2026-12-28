---
id: console/managed-runtime/readiness
title: "Managed Ravi Readiness Checks"
kind: checks
domain: console
capability: managed-runtime
feature: readiness
owners:
  - ravi-console
status: draft
normative: false
---

# Managed Ravi Readiness Checks

## Scope Snapshot

- Current delivery is Codex-only `Managed Ravi P0`.
- One managed instance maps to one persistent Ravi installation in one
  Firecracker microVM.
- Host provisioning/lifecycle reuses the generated Ravi Deck SDK.
- Chat/runtime interaction reuses generated `@ravi-os/sdk` canonical chat,
  session, and stream clients.
- Agent Inbox, agent-to-agent communication, centralized NATS/JetStream, and
  the public relay are not P0 dependencies.
- `remote_relay` remains the next connection adapter after
  `private_ravi_sdk`.

## Contract Checks

- Console uses separate organization, project, managed-instance, operation,
  installation, agent, session, host, and Deck VM provenance ids.
- Desired and observed instance state are distinct.
- Every mutation is idempotent and has one durable operation record.
- Runtime-control, Deck, and guest have independent least-privilege credentials.
- Browser responses contain no `dctx_*`, `rctx_*`, bootstrap/provider secret,
  private guest address, host path, VM socket, or raw SDK response.
- Product code targets the Ravi-owned connection abstraction.
- The P0 adapter is `private_ravi_sdk`; relay remains provider-neutral and
  deferred.

## Deck Checks

- Runtime-control imports the generated Ravi Deck SDK.
- Deck registry, OpenAPI, schemas, and generated client have no drift.
- Host readiness gates placement.
- VM lifecycle is reconciled after runtime-control and Deck restarts.
- Remote E2E compares inventory and reserved capacity to the pre-run baseline;
  it does not require an otherwise empty dedicated host and never cleans up VM
  records outside its exact ephemeral managed-instance ref.
- Firecracker uses jailer, unique uid/gid, cgroup v2, netns, firewall, bounded
  disks, and explicit capacity reservations.
- Destroy verifies compute, process, network, disk, credential, and reservation
  cleanup instead of only mutating Deck state.

## Ravi SDK Checks

- Runtime-control imports `@ravi-os/sdk` and its stream client.
- Real guest tests cover canonical chat ensure/message create/read,
  `sessions.list`, `sessions.read`, `stream.chat`, `stream.session`, and
  `sessions.runtime.interrupt`.
- Human chat contains no `sessions.send` call or `[System] Inform` envelope.
- Context grants are narrow, revocable, instance/session scoped, and never use
  the bootstrap admin key.
- Lifecycle readiness authenticates the persistent controller with
  `self.whoami` only. It does not call `sessions.list`, chat, stream, or runtime
  mutation methods until local Ravi has issued the corresponding short-lived
  operation context.
- Stream reconnect does not duplicate messages/turns or reorder canonical
  events.
- Provider-native Codex identity never replaces Ravi session identity.
- Console persists `chat_message_create`, `chat_sync`, `session_sync`, and
  `turn_interrupt` in the Ravi Control operation ledger; Agent Inbox is not
  used.
- Operation claims are outbound-only, exclusive, expiring, recoverable, and
  monotonic; duplicate client/idempotency keys do not create a second message
  or turn.
- Command reports preserve the first session start time with the timestamp
  column encoder; connecting, heartbeat, terminal, and failure reports execute
  against the production database without raw `Date` parameters.
- Prompt, response, history, and raw session-event content are encrypted at
  rest with binding AAD and never copied into safe metadata, logs, audit, or
  failure strings.
- Runtime-control consumes generated Ravi SDK chat/session/stream clients for
  ensure/create/read/interrupt/events; no private HTTP protocol is copied.
- Message creation subscribes before dispatch, uses non-blocking SDK ingress,
  and terminalizes from the canonical runtime stream. `turn.interrupted`
  cancels the message operation and leaves both message and interrupt
  operations terminal.
- `turn_interrupt` persists the exact active message operation id. Its
  successful report atomically cancels only that target, runtime-control aborts
  the matching local worker, an exact duplicate interrupted-cancellation
  report is acknowledged idempotently, and a newer turn cannot be cancelled by
  a delayed interrupt. Historical prompt ids are accepted only for
  pre-migration operations.
- The first canonical chat binding creates or binds the primary Ravi session
  through the SDK's target-agent contract; later messages reuse that binding
  and never create a second agent, chat, session, message, or turn for a retry.
- Bootstrap and rotation grants give the controller explicit access only to the
  primary `managed-ravi` session, explicit modification of that same session,
  and the narrow `read:sessions.runtime:interrupt` capability. They do not
  grant wildcard session access/modification or authority over operator-created
  sessions.
- First boot writes immutable instance identity as mode `0600` owned by the
  unprivileged Ravi runtime user, so the private controller gate can validate
  signed rotations without running as root.
- The private controller gate keeps `ProtectSystem=strict` and can write only
  the Ravi context registry plus provisioning state required for an atomic
  controller rotation; it cannot write the remaining appliance filesystem.
- Chat and session events are checkpointed in bounded batches and Console
  streaming resumes after the last accepted cursor without gaps or duplicate
  messages.
- Canonical chat plus session reconciliation restores the same conversation
  after a browser reload or runtime-control restart.
- Ravi SDK response bodies have explicit time and byte limits; history sync
  requests only the recent bounded window and a timeout or oversized response
  terminalizes the operation instead of keeping the session busy.
- Expired message delivery is never replayed. Its operation becomes
  `managed_runtime_prompt_delivery_uncertain`, the uncontended active session
  becomes failed, and the audited reconciliation also repairs legacy drift
  without overriding newer or active commands.
- Controller credential rotation atomically validates a replacement and
  revokes the previous context before its TTL expires.
- An admin-audited system `rotate_controller` can reconstruct a missing/stale
  private connection or recover opaque Console/host credential-reference drift
  only for the exact claimed host/image/VM/Deck binding. Revoked connections,
  restore, and user operations remain strict; recovery mode is explicit in
  audit and no context key is exposed.
- Cross-organization and project-denied actors cannot discover agents/chats,
  read content, create messages, subscribe to events, or interrupt turns.
- The production E2E creates one meaningful canonical message through Console,
  observes a non-empty Codex response and terminal event, reloads history,
  interrupts a controlled long turn, and proves exactly-once message/turn
  execution without polluting history with count-based prompts.
- `bun scripts/managed-runtime-readiness.ts` uses only the canonical Ravi
  Control chat read/message/sync/interrupt routes for conversational behavior;
  it never POSTs to the legacy managed-session command route. Reading that
  ledger for terminal command state and bounded runtime events remains allowed.
- The production E2E rejects or redirects an unauthenticated canonical chat
  read to the configured HTTPS authentication boundary without recording its
  signed URL, preserves
  the exact binding, user message, and agent reply across stop/start,
  runtime-control restart, Deck restart, and restore, then proves the chat is no
  longer readable after delete.

## Security Checks

- Image and snapshots contain no reusable credentials or machine identity.
- Image build verifies the embedded bootstrap public key against the
  content-addressed contract and records its digest in manifest/provenance.
- First-boot credential is single-use, instance/VM/image/host bound, and expires
  within 10 minutes.
- Console signs exact bootstrap bytes only for the current unexpired placed
  operation claim; runtime-control writes those bytes to a root-only inbox and
  never receives the signing private key.
- Console returns the one-time controller claim token only to runtime-control;
  the signed guest payload and audit contain only its hash. Private claim tests
  cover success, wrong token, expiry, replay, atomic erasure, and absence from
  logs, process arguments, product rows, Deck state, and browser responses.
- Guest gateway and Deck gateway are private-only.
- Cross-org/project read, stream, prompt, lifecycle, restore, and delete tests
  fail without metadata leakage.
- Revocation blocks control within 10 seconds p95.
- Secret canaries are absent from image, Deck state, logs, traces, product rows,
  browser payloads, and diagnostic bundles.
- Codex uses the host-local strict Responses API broker; the guest image,
  persistent disk, process environment, and Codex config contain no provider
  credential.
- Broker tests reject unknown VM source addresses, non-Responses paths,
  methods other than `POST`, query strings, caller authorization forwarding,
  oversized bodies, and unavailable/revoked registry entries.
- Deck tests prove only the per-VM private gateway can reach broker port 7443;
  public interfaces, other guests, and every other guest-to-host port remain
  denied.
- A host-firewall regression test proves that the exact per-VM broker `INPUT`
  rule is installed ahead of a default-drop UFW/iptables policy and removed
  idempotently with the VM, without adding a broad interface or subnet allow.
- A real Codex prompt succeeds through the broker, provider revocation produces
  a stable safe failure, and no prompt/response/header body is logged.

## State And Recovery Checks

- The long-lived `managed-runtime-control` process registers and heartbeats its
  host/image, atomically claims operations, and renews an active operation lease
  continuously at less than half the claim TTL even while a Deck call is
  pending. Heartbeat, phase, and terminal reports are serialized and never
  regress progress or overwrite the original terminal failure.
- Runtime-control inspects by the stable managed-instance ref before create, so
  retries after prepare/start do not call Deck create with a conflicting
  operation ref or allocate a duplicate VM.
- A controller skips operations assigned to another host and can delete or
  maintain its existing VMs after its active immutable image revision changes;
  such claims preserve the original instance image binding and do not block
  newer compatible work behind an older operation.
- Runtime-control extracts safe typed Deck codes from top-level SDK fields and
  `body.error|reason|code|message`; `managed_vm_not_found` from inspect is the
  expected create precondition and proceeds to one idempotent Deck create.
- Runtime-control tests prove a free-form mixed-case display name is projected
  to a deterministic unique Deck name matching `[a-z0-9][a-z0-9-]{2,62}`;
  display-name formatting never causes `managed_vm_name_invalid`.
- Delete is idempotent when generated Deck reports `managed_vm_not_found`:
  runtime-control erases instance credentials and any known pending bootstrap,
  reports verified `deckState=absent`, and converges the instance to `deleted`.
  Console permits a new delete operation after a failed delete while observed
  state is not yet `deleted`, but continues rejecting every non-delete action.
- Bootstrap bytes and the pending one-time claim are persisted atomically under
  a private host directory before Deck prepare. A runtime-control restart uses
  the same pending claim instead of issuing a mismatched bootstrap.
- The claimed Ravi child context is stored mode `0600`, the pending claim is
  erased after exchange, and only hashed `cred_*`/`endpoint_*` references reach
  Console.
- Controller rotation persists prepare/claim/swap/ack phases, survives a host
  restart after local credential replacement, never issues a second grant for
  the same operation, and erases the claim token after acknowledged recovery.
- Runtime-control atomically maintains the broker source registry before VM
  start/readiness and revokes the entry on stop/delete.
- The systemd service runs as the dedicated unprivileged
  `ravi-runtime-control` user, depends on the private managed Deck service, has
  a read-only application/SDK tree, and can write only its private state tree.
- Clean stop/start, guest reboot, daemon restart, and runtime-control restart
  preserve Ravi identity and history.
- An already-provisioned guest with an empty `/run` recreates `/run/ravi`
  before NATS/Ravi sandbox setup and returns to machine-readable readiness.
- Reboot preserves machine id, SSH host fingerprint, installation id,
  controller id, image binding, and persistent state without consuming a
  second bootstrap grant.
- Runtime-control reconciles every non-terminal operation.
- Retry carries the latest failed retryable action/source operation and never
  creates a duplicate VM, installation, agent, or session. A retry after a
  partially applied restore reuses only the exact Deck replacement bound to the
  failed restore operation and backup. Controller authority issuance accepts
  only the validated `retry -> restore|rotate_controller` envelope.
- Emergency admin lifecycle recovery is idempotent, audited as a system actor,
  enters the normal operation ledger, and fails closed for deleted, unbound,
  or state-incoherent instances. It never calls Deck or the guest directly and
  never substitutes for the public Console E2E.
- Backup while ready performs stop, closed-state snapshot, checksum verification,
  and resume before success; backup while stopped remains stopped.
- Every public `backupRef` comes from a succeeded backup operation for the same
  organization and instance. Foreign, incomplete, deleted, and unknown refs are
  rejected without metadata leakage.
- Backup storage contains an encrypted state container, its root-only key, and
  exact metadata/checksums; Console receives no disk bytes, key, private host
  path, or controller credential.
- Restore requires stopped state and replaces the Deck VM id/generation while
  preserving managed-instance, installation, initial-agent, and Ravi-session
  identity.
- Restore uses a fresh rootfs machine/SSH identity and blank bootstrap medium,
  patches state/VM/provider bindings, validates the restored controller, rotates
  it, proves the old context rejected, and finishes stopped.
- Restore progress remains monotonic through its nested controller rotation;
  the rotation substep stays inside the restore progress interval instead of
  reusing the standalone rotation baseline.
- Recovery from an already-restored replacement rejects the stale current
  credential, loads only the credential snapshot named by the exact Deck
  `restoredFromBackupRef`, validates it through the private Ravi SDK, rotates it,
  and leaves no backup credential or context material in reports.
- A different operation may discard an expired local rotation checkpoint only
  while it remains at `grant_issued`; every later rotation phase remains bound
  to the original operation and fails closed on conflict.
- The guest replaces a different expired checkpoint only at side-effect-free
  `authorized` with expired grant and claim windows. Tests prove
  `replacement_issued`, `previous_revoked`, `claimable`, and `claimed` are not
  silently erased.
- Runtime-control and Deck restart tests prove backup/restore idempotency and no
  duplicate replacement VM or capacity reservation.
- Backup/restore meets P0 RPO <= 1 hour and RTO <= 4 hours.
- Delete is idempotent and reaches deleted only after accepted cleanup/retention
  handling; P0 removes every instance backup and its disk reservation.
- One hundred lifecycle cycles leave no orphaned resource.

## UX Checks

- One primary action creates an instance with defaults.
- Lifecycle state, phase, progress, safe error, and next action are coherent.
- Failed state renders the specific safe failure code, operation action/id,
  phase and completion time with retry guidance; a generic `Control failed`
  banner by itself fails the UX check.
- Ready instance supports chat, live response, reloadable history, interrupt,
  start, stop, restart, retry when safe, and inline-confirmed delete.
- Loading, empty, offline, reconnect, stopped, degraded, deleting, and failed
  states pass desktop/mobile and keyboard/accessibility coverage.

## Measured Targets

- Create operation persisted/responded <= 2 seconds p95.
- Prebuilt appliance to ready <= 180 seconds p95.
- Start to SDK-ready <= 60 seconds p95.
- Verified stop <= 60 seconds p95.
- Ready prompt reaches Ravi SDK <= 2 seconds p95, provider latency separate.
- Stream reconnect restores current state <= 10 seconds p95.
- Host load passes at 80 percent of declared allocatable capacity.
- Remote E2E and 24-hour canary pass on a production-shaped host.

## Release Checks

- Focused tests, migrations, typecheck, lint, build, SDK drift, remote E2E,
  security negatives, load/soak, backup/restore, and rollback drills pass.
- Every accepted criterion links to versioned evidence.
- At least two operators can follow the runbook.
- Rollout stays allowlisted until security and capacity gates advance it.
- The published planning canvas matches this spec revision and does not put
  Inbox or relay ahead of Managed Ravi P0.
- `bun test scripts/managed-runtime-readiness.test.ts` proves the evidence
  guard rejects sensitive keys, bearer/context values, private addresses, and
  host paths, projects Deck state without private endpoints, and prevents the
  readiness harness from regressing to legacy prompt/session command writes.
- `bun scripts/managed-runtime-readiness.ts` passes through the authenticated
  production Console API and the dedicated host without direct DB, guest
  gateway, Deck gateway, or copied AuthKit credentials.
- A failed harness run either deletes its unique instance automatically or
  emits the bounded cleanup follow-up code before an operator closes the run.

## P0A Appliance Checks

- Appliance build inputs are pinned and hashed, including kernel, base
  filesystem, Ravi release/revision, Bun, NATS, Codex, and appliance scripts.
- Provenance, SPDX SBOM, rootfs manifest, and a safe image hygiene report are
  emitted next to the content-addressed artifact.
- Two Firecracker clones from the exact rootfs digest reach readiness and have
  different machine ids, SSH host fingerprints, Ravi installation ids,
  controller ids, and controller context ids.
- A forced transient readiness failure is retried successfully on the next boot
  without consuming a second bootstrap grant or changing persistent identity;
  a permanent provisioning failure is still rejected.
- Clock skew validation succeeds over the declared HTTPS egress path and has no
  dependency on UDP/123. A hanging or unavailable `timedatectl`/D-Bus path is
  bounded and falls back without exhausting the Deck readiness deadline.
- Every command, DNS resolver, block-device, and provider-health readiness probe
  is bounded. A forced hang identifies its safe current check through the
  private `503` readiness projection and terminates before the Deck deadline.
- The private readiness gate starts independently of the final readiness result,
  exposes no raw check details, and rejects controller claim/rotation until the
  signed appliance is fully ready.
- Deck start times out or quarantines when SDK health is open but the private
  appliance readiness projection is negative or absent. Runtime-control reports
  the safe failed-check code instead of collapsing it into a generic timeout.
- Successful first boot erases payload/signature and leaves only the narrow
  controller credential in its root-only `0600` delivery boundary.
- Appliance first boot and controller rotation normalize the real Ravi
  `context.issue` epoch-millisecond expiry to the credential contract's
  ISO-8601 UTC representation before persisting or returning authority.
- The exact packaged Ravi CLI proves that revoking the temporary first-boot
  admin with `--no-cascade` preserves the issued controller child context;
  that child must authenticate through `self.whoami` before the immutable
  image can be registered or placed.
- Firecracker negative boots for missing, expired, image-mismatched, and
  replayed bootstrap packages fail with their exact safe codes before Ravi DB
  or JetStream state exists.
- Repeated cold boots never invoke first boot before both state and bootstrap
  volumes are mounted.
- The raw Firecracker validation launcher is P0A lab evidence only; P0B still
  requires Deck SDK orchestration, jailer, cgroup, netns, firewall, encrypted
  state, cleanup, and capacity admission.
