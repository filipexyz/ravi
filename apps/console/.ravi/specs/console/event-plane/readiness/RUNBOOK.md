---
id: console/event-plane/readiness
title: "Remote Relay Readiness Runbook"
kind: runbook
domain: console
capability: event-plane
feature: readiness
owners:
  - ravi-console
status: draft
normative: false
---

# Remote Relay Readiness Runbook

## Before Activation

1. Confirm Managed Ravi's `private_ravi_sdk` adapter has accepted evidence for
   identity, authorization, session read/send/stream, revocation, audit, and
   reconnect.
2. Compare the relay protocol to that connection contract and record any
   proposed product-contract change for approval.
3. Verify relay work has independent owner/capacity and will not block managed
   runtime operations.
4. Keep Agent Inbox, agent-to-agent communication, and central NATS out of the
   first relay milestone.

## Evidence

Record Console, relay, Ravi runtime, protocol, ticket-key, host profile, and
test revisions; connection/load counts; latency/resource results; cross-org and
security negatives; canary interval; incident/rollback drills; and safe
correlation ids.

Never record raw tickets, context keys, prompts, messages, tool payloads,
provider credentials, channel credentials, local addresses, or customer data.

## Rollout

1. Deploy relay with ticket issuance and controller access disabled.
2. Enable one named internal installation and operator.
3. Permit only `runtime.describe` and `session.list`.
4. Run protocol, isolation, load, reconnect, revocation, drain, and rollback
   suites.
5. Run a 24-hour allowlisted canary.
6. Advance only when every criterion in `console/event-plane/readiness` has
   linked evidence and no critical/high finding remains.

## Rollback

Disable new tickets, close controller streams, drain relay instances, restore
the previous compatible protocol release, and leave local Ravi state and
managed-runtime operation untouched. Rollback MUST NOT unlink installations or
expose a local listener.
