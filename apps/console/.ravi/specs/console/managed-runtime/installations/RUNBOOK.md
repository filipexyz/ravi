---
id: console/managed-runtime/installations
title: "Organization Installation Identity Runbook"
kind: runbook
domain: console
capability: managed-runtime
feature: installations
owners:
  - ravi-console
status: draft
normative: false
---

# Organization Installation Identity Runbook

## Create And Hand Off

1. Owner/admin prepares the `install.yaml` desired manifest.
2. `POST /api/cli/installations` with `{ name, desired }`.
3. Deliver only the `bootstrapToken` and the installation id to the operator,
   through a channel appropriate for a secret; it expires in 15 minutes.
4. The installation exchanges it at
   `POST /api/cli/installations/bootstrap`.
5. If the token must be replaced, create a new installation (or a new token)
   from Console. A consumed or expired token is never reissued.

## Diagnose An Installation

Use Console first; the installations list already has the answer for most
cases.

| State | Meaning | Action |
| --- | --- | --- |
| `requested` | created, never bootstrapped | token expired or bootstrap failed; create again |
| `bootstrapped` | credential issued, no report yet | check the reconciler process and NATS/network |
| `configured` | applied, not verified | wait for the next state report |
| `healthy` | applied hash equals desired | none |
| `drifted` | `applied_hash != desired_hash` | inspect the reported `drift` entries |
| `blocked_human` | a gate needs a person | read the gate id, complete the human step |
| `degraded` | doctor check failed | read doctor ids and short errors |
| `decommissioned` | tombstone, machine burned | create a new installation on a new machine key |

Never ask for the bootstrap token, provider tokens, prompts, chat content, or
logs. The Console does not store them.

## Change Desired State

Desired state has a version and a hash. After a desired change, the installation
reports the new `appliedHash`. Until it matches, the state is `drifted`.

## Revoke And Decommission

1. Revoke the organization installation from Console.
2. Confirm status `decommissioned`, sessions revoked, and the machine
   fingerprint no longer bootstraps.
3. If the same host must rejoin, it needs a new machine key; the burned
   fingerprint is intentional.

## Rollback

Revert the code and the migration only before production applies it. The
migration is idempotent (`IF NOT EXISTS`), additive, and keeps `subject_type`
defaulting to `user`, so old `ravi login` sessions keep working. The
`decommissioned` enum value is additive.
