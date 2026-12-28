---
id: console/ravi-control/readiness
mode: runbook
---

# Ravi Control Readiness Runbook

## Evidence Packet

For each phase capture:

- source revisions for Console, OSS, appliance, Deck, runtime-control, relay;
- environment and deployed versions;
- test actor/org/project/installation ids using opaque references;
- declared thresholds and actual measurements;
- focused test/build outputs;
- remote operation/chat/stream/audit evidence;
- cleanup evidence;
- known limitations and rollback decision.

Do not include credentials, tokens, prompts, message bodies, tool arguments,
private endpoints, customer files, or raw provider payloads.

## Gate Procedure

1. Confirm prior phase is accepted and no rejection criterion is open.
2. Deploy only validated revisions through the authorized deployment path.
3. Create isolated temporary organizations/installations where possible.
4. Run positive flow, authorization negatives, failure injection, recovery,
   and cleanup.
5. Compare actual results with declared thresholds.
6. Record unresolved severity and rollback status.
7. Obtain second-operator reproduction for operational gates.
8. Advance rollout only after evidence is linked to the phase.

## Canary

- Start with internal managed installation and one internal linked installation.
- Hold feature flags and adapter rollback independently.
- Monitor denials, grant replay, stream lag, reconnect, operation failures,
  backup/restore, secret/content telemetry regressions, and cross-org signals.
- Any severity-1/2 isolation, authorization, secret, durability, or recovery
  defect stops the clock and requires fix, rollback, and a new seven-day window.
- Preserve local Ravi usability during rollback.

## Rollback

Rollback MAY disable the workspace feature, new mutation classes, relay
admission, or a protocol version independently. It MUST NOT delete canonical
local chat, operation evidence, installation identity, or audit. Managed
installations remain locally operable and linked installations disconnect
safely.
