---
id: console/ravi-control/readiness
title: "Ravi Control Roadmap And Readiness"
kind: feature
domain: console
capability: ravi-control
feature: readiness
tags:
  - ravi-control
  - roadmap
  - readiness
  - e2e
  - canary
  - security
owners:
  - ravi-console
status: draft
normative: true
---

# Ravi Control Roadmap And Readiness

## Definition Of Done

Ravi Control is done only when an authorized organization team can govern both
a managed Codex Ravi and an enrolled linked Ravi through the same product
identity, chat, access, operation, connection, and activity contracts, with
accepted remote evidence for security, recovery, backup/restore, relay failure,
and an operational canary.

Schema tests, mocks, local-only browser tests, process drivers, and manual
screenshots are supporting evidence. They do not replace production-shaped
remote E2E evidence.

## Delivery Phases

### Phase 0: Canonical Contracts

Deliver:

- Ravi Control root and feature specs;
- one-installation/one-organization identity;
- seven-area workspace model;
- dual authorization, operation, adapter, activity, and failure contracts;
- explicit removal of NATS, Inbox, Mail, and inter-agent dependencies.

Exit:

- focused specs resolve without ambiguity or contradictory normative parents;
- Managed Runtime and relay reference Ravi Control as product authority;
- implementation tasks are dependency ordered and profile-owned.

### Phase 1: Canonical Managed Chat

Deliver:

- provider-neutral OSS chat ensure/message ingress in the generated Ravi SDK;
- Console actor, chat, agent, and session bindings;
- idempotent message submission and canonical acknowledgement;
- chat and session cursor streams, encrypted mirror, reload, and interrupt;
- private Managed Ravi adapter integration.

Exit:

- one real Console user message exists as one canonical Ravi `chat_message`;
- response/history come from canonical chat/runtime surfaces;
- reload and reconnect do not replay the prompt or duplicate timeline entries;
- cross-org, wrong installation, hidden agent, revoked actor, duplicate message,
  expired/replayed grant, and local denial fail closed;
- product chat contains no `sessions.send` or `[System] Inform` fallback.

### Phase 2: Organization Workspace

Deliver:

- `/org/control` shell, organization/installation switcher, optional project
  filter, deep links, and seven-area navigation;
- functional Overview, Chat, Operations, and Activity for managed
  installations;
- one-click managed create plus lifecycle, diagnostics, backup/restore, and
  deletion through the common operation projection;
- accessible desktop/mobile states.

Exit:

- permitted installations only are discoverable through every UI/API surface;
- an authorized user can create, chat, interrupt, restart, backup/restore, and
  delete without host, VM, IP, context, or Deck knowledge;
- observers cannot mutate and project-limited users cannot escape mappings;
- UI state matches durable/local truth and never claims transport success as
  operation success;
- visual, accessibility, focused test, typecheck, lint, and build gates pass.

### Phase 3: Agents, Capability, And Access

Deliver:

- signed safe capability snapshots and compatibility/drift handling;
- Agents read model for profiles/models/Ravi Apps/skills/tools/commands;
- Admin, Operator, Member, Observer, and Auditor bundles;
- resource bindings, policy versions, permission explain, and revocation;
- functional Access area.

Exit:

- Console renders no operation absent from a verified current snapshot;
- discovery is filtered in Console and rechecked locally;
- explain identifies binding, scope, action/risk, policy version, compiled
  capability group, approval rule, and denial source safely;
- snapshot/API/audit contain no secret, prompt, file, credential, or raw local
  policy content;
- membership/binding revoke blocks new work immediately.

### Phase 4: Governed Mutations And Approvals

Deliver:

- generalized operation ledger and signed operation grants;
- approval policies by resource/action/risk;
- low-risk mutations, dry run, cancel/retry/expiry, terminal evidence;
- mutating Agents and Operations flows in accepted risk order;
- break-glass and Activity correlation.

Exit:

- every mutation has Console/local decisions, actor/resource provenance, risk,
  policy version, approval, adapter, and terminal evidence;
- destructive/secret-bearing work cannot execute without its dedicated flow;
- grant replay, duplicate delivery, stale policy, and revoked access cannot
  repeat or start a mutation;
- break-glass is bounded, alerted, reviewed, audited, and locally constrained.

### Phase 5: Linked Ravi Relay

Deliver:

- one-time organization-bound enrollment and installation-generated identity;
- provider-neutral outbound WSS runner and dedicated relay cell;
- typed versioned protocol, tickets, heartbeat, ack/cursor, backpressure,
  reconnect, cancellation, revocation, and safe presence;
- Connections area and read-only preview before chat/mutations;
- canonical chat and operation adapters after preview acceptance.

Exit:

- linked Ravi requires no inbound listener, public SDK, VPN, or firewall rule;
- cross-org connection/action and enrollment replay fail closed;
- relay cannot mint grants, bypass local permission, or retain canonical chat;
- managed and linked adapters produce equivalent product/activity semantics;
- relay, installation, Console deploy, partition, overload, and revoke drills
  pass with bounded recovery and replay.

### Phase 6: Enterprise Operations And Canary

Deliver:

- relay cell capacity/admission and active/standby recovery plan;
- key/certificate/credential rotation and protocol rollout windows;
- SLOs, alerts, incident and rollback runbooks, audit export, retention and
  residency controls;
- measured capacity/cost by organization/installation;
- canary cohort, upgrade/rollback evidence, and second-operator drill.

Exit:

- seven consecutive days of canary operation with no unresolved severity-1/2
  security, isolation, durability, or recovery defect;
- declared connection/bandwidth/memory/disk envelopes and admission pass;
- cell/host loss, controller/installation key rotation, backup/restore,
  rollback, and incident simulation pass within SLO;
- adversarial isolation finds no cross-org frame, metadata, stream, search,
  count, activity, or audit leakage;
- runbooks are executable by a second operator without source-author help.

## Mandatory Acceptance Matrix

### User Outcome

- One action creates a managed Codex Ravi with safe defaults.
- One bounded enrollment links an existing Ravi to one organization.
- The same workspace can select either kind and preserve identical product
  semantics where the capability is supported.
- Chat is canonical, live, reloadable, interruptible, and non-duplicating.
- Overview, Agents, Operations, Connections, Access, and Activity expose useful
  governed state with safe failure explanations.
- Backup/restore and deletion have explicit consequence and verified outcome.

### Identity And Isolation

- User, organization, installation, project, agent, chat, session, message,
  turn, operation, adapter, host/VM, and provider ids remain distinct.
- One installation cannot connect, read, stream, act, or audit under another
  organization.
- Project scope narrows access consistently across every API and stream.
- Hidden resources do not leak through any indirect surface.

### Authorization And Revocation

- Every operation requires current Console and local Ravi authorization.
- Grants are short-lived, signed, scoped, nonce-protected, and replay-safe.
- Approvals bind exact actor, resource, action, input digest, risk, policy, and
  expiry.
- Revocation blocks new work immediately and terminates affected live control
  within 10 seconds p95 for managed and linked paths.

### Chat And Streaming

- Accepted message acknowledgement is backed by a canonical local message id.
- Message submission is idempotent by actor/chat/client message id.
- Stream reconnect resumes from monotonic cursor and stays bounded.
- Browser reload reconstructs canonical history without replay.
- Safe operational stores contain no plaintext chat/tool/provider content.

### Operations And Recovery

- Desired and observed state remain separate.
- Every mutation has one durable operation and terminal local evidence.
- Claims, retries, conflict, expiry, cancel, and unknown outcome are safe.
- Managed runtime/host/guest and relay/installation restarts reconcile.
- Backup/restore preserves the contracted identity and canonical continuity.
- Delete proves full runtime/infrastructure/product cleanup.

### Connection And Relay

- Private guest control and linked relay use independently revocable narrow
  identities; no browser gets either credential.
- Linked connection succeeds outbound with no public local listener.
- Protocol is typed, versioned, bounded, backpressured, resumable, and
  observable.
- Initial TLS WSS connection SHOULD complete within 2 seconds p95 from the
  declared test region.
- Connected read-only relay request/response SHOULD stay within 300 ms p95 and
  750 ms p99 from Brazil under the declared baseline.
- Relay/network recovery SHOULD restore presence within 10 seconds p95 after
  network availability returns.
- A 1,000-idle-installation and reconnect synthetic profile demonstrates no
  unbounded memory, descriptor, queue, or retry growth before customer rollout.

### Security And Privacy

- No public Deck, hostd, SDK, daemon, NATS, private guest, shell, or terminal
  surface exists.
- No secrets or content enter safe activity, logs, Sentry, metrics labels,
  task artifacts, or browser diagnostics.
- Controller, installation, signing, and relay credentials rotate without
  broad outage or bootstrap-admin recovery shortcuts.
- Destructive/secret-bearing actions have dedicated threat-modeled flows.
- Security review and incident simulation pass before general availability.

### Quality And Evidence

- Focused unit/contract/integration/security tests pass.
- Console typecheck, lint, and production build pass without exclusions created
  for Ravi Control.
- OSS focused tests and `make quality` pass for public plumbing.
- Desktop/mobile browser QA verifies nonblank layout, no overlap, core flows,
  keyboard/accessibility, reconnect, and errors.
- Remote API/browser E2E uses temporary resources and cleans them up.
- Every measured result records source revision, environment, configuration,
  time window, expected threshold, actual value, and artifact reference.

## Rejection Criteria

Ravi Control MUST NOT be called ready when any of these is true:

- human chat still uses `sessions.send`;
- one installation spans multiple organization trust domains;
- Console can broaden local Ravi authority;
- relay, browser, or host network access is treated as authorization;
- operation success is inferred from HTTP/WebSocket acknowledgement;
- any public local SDK/daemon/NATS/admin listener is required;
- NATS, Agent Inbox, Ravi Mail, or agent-to-agent communication is a hidden
  prerequisite;
- cross-org or hidden-resource leakage remains;
- backup/restore, revocation, reconnect, rollback, or cleanup lacks remote
  evidence;
- canary or second-operator runbook evidence is missing.
