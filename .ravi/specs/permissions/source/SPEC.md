---
id: permissions/source
title: Permission Source
kind: capability
domain: permissions
capability: source
capabilities:
  - interface
  - local
  - fail-closed
tags:
  - permissions
  - authority
  - channel-free
  - console-ready
applies_to:
  - src/permissions/source
owners:
  - ravi-dev
status: active
normative: true
---

# Permission Source

## Intent

One door for every permission decision. Today more than twenty files compute what a person, an agent or a job
may do on their own. `PermissionSource` is the single place they will ask, so where the answer lives (this
installation's tables now, the Console later) is one implementation behind one interface, and callers never see
which. Design: `research/2026-12-03-permissoes-limpo-desenho.md` (parts 3.2 and 3.4, PR 1a).

This capability is the first slice (PR 1a-i): the interface and its local implementation. No caller uses it yet and it
changes no behaviour.

## Rules

- `PermissionSource.decide(query)` is the only call callers will make. It returns the capabilities a turn gets, the
  agent ceiling, where the capabilities came from, and a hash of the canonical set.
- `LocalPermissionSource` MUST return exactly what the calculation of today returns (`contactTurnAuthority`, the same
  one a live turn runs and the authority parity report reads). It MUST NOT add, drop or reorder what that returns.
- A read that fails MUST raise `PermissionSourceError` with `code: AUTHORITY_UNAVAILABLE`, the real cause in `cause`
  and `retryable: true`. It MUST NOT return an empty or partial answer (invariant I6: a failed lookup is neither
  "allowed" nor "denied"). The same goes for an answer that carries no capability lists.
- A malformed question (an unknown `kind`, an empty `agentId`, `contactId` or `chatId`) MUST raise
  `ACCESS_QUERY_INVALID` (`retryable: false`) without calling the calculation.
- The capability hash is over the canonical set `permission:objectType:objectId`, deduplicated and sorted. The
  `source` label, the order and repeats MUST NOT change it.
- The mode of each area is read by `permissionSourceMode(area)`: `legacy` unless the setting
  `permissions.source.<area>` is exactly `source`. Every area starts on `legacy`. Anything else (a typo, an empty
  value, an unreadable setting) is `legacy`.
- The `permissions.` settings prefix is refused to any enforced scope for `settings set` and `settings delete`, so an
  agent or a contact never flips a flag. Areas: `turn`, `gateway`, `credentials`, `automation`, `owner`, `writes`.
- The source MUST NOT name any channel. It has no import path into the runtime: the default wiring that reaches
  `contactTurnAuthority` is `local-default.ts`, which no module imports yet.

## Not in this version

The write side (`request`, `narrow`, `submitApproval`), `inventory`, `ravi permissions show|inventory`, the
architecture test that forbids reading permission outside the source, the per-turn decision hash in the trace, the
parity replay, and moving any caller. Each is a later PR of the same design, behind the flag of its area.
