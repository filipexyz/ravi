---
id: console/ravi-control/operations
title: "Ravi Control Operations"
kind: feature
domain: console
capability: ravi-control
feature: operations
tags:
  - ravi-control
  - operations
  - lifecycle
  - approvals
  - reconciliation
owners:
  - ravi-console
status: draft
normative: true
---

# Ravi Control Operations

## Intent

Ravi Control uses one provider-neutral operation ledger for chat control,
runtime/lifecycle actions, governed mutations, and linked or managed delivery.
An API response or transport acknowledgement is not operation success.

## State Machine

Every imperative operation MUST follow a monotonic state machine:

```text
requested -> authorized -> queued -> dispatched -> accepted -> executing
          -> awaiting_approval -> succeeded | failed | cancelled | expired
```

An operation records actor, organization, installation, optional project,
resource, product action, risk class, idempotency key, TTL, policy version,
Console decision, local decision, approval state, adapter, safe progress,
attempts, and terminal evidence.

## Desired State Versus Imperative Work

Persistent lifecycle/configuration uses desired and observed state plus
reconciliation. Chat messages, interrupts, approvals, retries, exports, and
one-shot mutations remain imperative operations. They MUST NOT be disguised as
desired-state changes.

Managed installation create/start/stop/restart/delete, backup/restore/update,
and controller rotation MAY reuse existing managed runtime operations while
being projected into the common Ravi Control model.

## Idempotency And Claims

- Every mutation MUST have an idempotency key scoped to actor, installation,
  action, and logical resource.
- A repeated key returns the original operation and MUST NOT repeat side
  effects.
- Delivery workers claim operations with bounded leases and renew before half
  the TTL while work is active.
- Terminal state is immutable except for an append-only correction record.
- Contradictory operations MUST be serialized or rejected with stable conflict
  semantics.
- Unknown destructive outcomes MUST reconcile before retry and MUST NOT be
  replayed automatically.

## Dispatch Adapters

The operation dispatcher targets a Ravi-owned adapter contract:

```text
describe
dispatch signed operation
subscribe/resume events
cancel/interrupt when supported
report connection health
close/revoke
```

`private_ravi_sdk` and `remote_relay` MUST produce the same product states,
authorization evidence, safe failure taxonomy, and activity correlation.

## Grants And Local Execution

Accepted work receives one short-lived signed grant for the exact operation.
Transport services cannot mint or broaden grants. Local Ravi validates and
materializes the granted capabilities as bounded turn/operation authority,
then records its own allow/deny and approval outcome.

The grant expires before it can become ambient installation authority. Replay,
wrong actor/org/installation/resource, stale policy, or nonce reuse fails
closed.

## Risk And Approval

Risk classes drive defaults:

- `read_only`: may execute directly when both authorities allow;
- `mutating`: SHOULD support preview/dry run and may require approval;
- `destructive`: MUST require explicit confirmation and configured approval;
- `secret_bearing`: MUST use a dedicated flow that prevents secret exposure to
  browser, relay, audit, or general operation payloads.

Approval is a structured state, not a chat phrase. Approvers must be authorized
for the resource and cannot approve after policy, operation, or grant expiry.

## Failure And Recovery

- Offline installations queue only explicitly eligible TTL-bound operations.
- Overload applies bounded backpressure and admission control.
- A failed operation stores a stable coarse code, failed phase, retryability,
  and safe terminal evidence.
- Reconciliation repairs Console/adapter/local drift without database surgery.
- Backup/restore MUST preserve installation identity only through an explicit
  audited restore contract and verify chat/runtime continuity afterward.
- Delete MUST verify process, network, disk, credential, capacity, and product
  cleanup before terminal success.

## User Experience

The Operations area groups active work and recent terminal evidence without
mixing raw transport frames or provider logs into the normal UI. It MUST show
what is happening, who requested it, target, risk, age, approval state, phase,
safe failure, and next action.

Destructive confirmation is inline/product-native and names the resource and
consequence. Browser alerts are not accepted UX.
