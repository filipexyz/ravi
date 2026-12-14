---
id: cloud/agents
title: Cloud Agents Runbook
kind: runbook
domain: cloud
capability: agents
status: draft
normative: false
owners:
  - ravi-dev
---

# Cloud Agents Runbook

## First Run

```bash
ravi cloud key status --json
ravi cloud key set --stdin --execute < ~/secrets/anthropic-key   # owner or admin
ravi agents publish triage --scope clinica --description "Sorts tickets" --execute
ravi cloud agents deploy triage --project clinica --execute
ravi cloud runs start triage "Summarize yesterday's open tickets" --project clinica --execute
ravi cloud runs follow <run>
```

## A Run Waits For Approval

```bash
ravi cloud runs show <run> --json
ravi cloud runs approve <run> <approval> --execute
ravi cloud runs deny <run> <approval> --reason "not now"
```

## A Cloud Task Never Finished

```bash
ravi tasks show <task>
ravi cloud runs show <run> --json
sqlite3 ~/.ravi/ravi.db "SELECT run_id, task_id, state, status, last_error FROM cloud_agent_task_runs WHERE state != 'acknowledged'"
ravi daemon logs | grep cloud-agents:task-watcher
```

- `state = active` with a `last_error`: the watcher could not finish the task
  or inform the session; it retries every 30 s.
- `state = delivered`: the result reached the session and the Console
  acknowledgement is pending.
- No login (`ravi whoami`): the watcher skips until `ravi login` again.

## Pending starts, including upgrades with a missing binding

1. Keep the task and any competing executor paused. Capture the local task,
   installation, organization, session, attempt number and idempotency key
   in the private incident record. Do not reconstruct an absent request
   binding from the current task or edit a pending row to permit a retry.
2. Have the original installation reconcile the exact key with the provider.
   A unique run with the same key and complete origin can be adopted by the
   watcher. Check all pages. Multiple matches, a changed login, an absent
   key or a partial history require provider investigation.
3. For a refusal before creation, require authoritative, durable evidence
   that the provider rejected this exact key, accepted no run and fenced
   all delayed submissions for it. A status code, age, empty list, missing
   receipt or local process exit is insufficient. The current Console
   contract has no negative receipt with that guarantee.
4. Without such evidence keep the reservation and escalate to the operator
   and provider for reconciliation. A corrected budget is a new request.
   Only after the provider has fenced the original key and the operator
   has verified the evidence may the operator retire the original task
   and authorize a replacement task. Preserve the old claim for audit.
   There is no automatic release or local reset of an uncertain start.

The same evidence requirement applies to a VM host that cannot observe a
claim. Preserve the original key. An empty observation never permits a new
submission. A host without a permanent negative receipt must keep the task
pending. This pilot has no host cancellation or reset operation.

## Interrupted dispatch or intermediate build

Inspect the installation history before upgrading from an intermediate
build. A pending start without the reserved origin key cannot safely be
adopted by name alone. Keep it pending even when the run ID is known.
A terminal plan with a non-null pending list and missing or unknown
plan version may omit related events. Preserve the plan and prevent ACK.
Compare task history, dependencies, parent events, assignments, document
sections, topic receipts and automation links against the original records.
Escalate any missing proof to the operator. Never fill a version, fabricate
a receipt or release an assignment to make recovery progress.

For a child whose dispatch is uncertain, check the exact assignment and
publication or admission receipt before reconciling with the worker.
Preserve a linked child and its claim. There is no automatic restart or
privileged reset for an ambiguous handoff.

Treat a registered active run without a stored origin key as unresolved.
Do not derive the missing key from the current session name. Keep it on
hold and seek independent evidence of the original registration. Preserve
all runs sharing a conflicting key for operator investigation.

A missing session name also requires independent reconciliation. Preserve
the original row, message ID and any receipts. Do not use the current
occupant of a reused name as evidence. For a notification rejected by a
consumer, verify the original session and broker history before intervening.
An expired broker message cannot be inferred to have run.

A VM receipt is bound to the full task snapshot. Even a timestamp change
can leave the original attempt unresolved. Preserve the original input,
digest, host receipt and task history. Compare them with the provider and
the operator before any replacement. Do not rewrite timestamps, clear a
claim, or resubmit. The pilot has no automated reconciliation for a changed
snapshot. Keep the executor offline until an operator can resolve it.
