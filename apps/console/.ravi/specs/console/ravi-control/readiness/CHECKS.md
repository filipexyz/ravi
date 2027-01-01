---
id: console/ravi-control/readiness
mode: checks
---

# Ravi Control Readiness Checks

- Phases execute in dependency order: contracts, canonical chat, workspace,
  agents/access, mutations, relay, enterprise/canary.
- Every phase has positive, negative authorization, failure, recovery, and
  cleanup evidence from the correct environment.
- Managed and linked installations share product semantics without sharing
  transport credentials or infrastructure identity.
- Canonical chat, idempotency, cursor resume, reload, interrupt, revoke, and
  local denial pass remotely.
- Cross-org/project/installation/agent/chat/operation/stream/activity isolation
  passes adversarial tests.
- Backup/restore, lifecycle soak, host/guest restart, relay/installation
  restart, network partition, overload, revocation, key rotation, rollback, and
  cleanup pass.
- Console typecheck/lint/build and OSS focused quality pass.
- Desktop/mobile/accessibility QA covers all seven areas and critical states.
- Capacity and cost are measured by organization/installation without
  high-cardinality or secret-bearing telemetry.
- Seven-day canary and second-operator runbook evidence exist before complete.
- No rejection criterion is waived implicitly.
