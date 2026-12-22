---
id: cloud/authority
title: Console Authority Document Decisions
kind: why
domain: cloud
capability: authority
status: draft
normative: false
owners:
  - ravi-dev
---

# Console Authority Document Decisions

## Why The Console Decides And The Daemon Verifies

Identity and roles move out of the daemon (local tags, grants per chat, approval cards) into the Console, which is the
single place an organization manages its people. A signed document lets the daemon decide offline from the Console's
last word, without a network call on every command, and lets the Console be a hard dependency without being on the
path of every turn.

## Why A Reader First, Without A Flag

The reader runs in production before anything decides from it, so the document can be compared with today's
permissions (the parity report) and the availability of the Console measured from every daemon. There is no switch to
fall back to the local system: the cut replaces it in one change.

## Why The Login Session For Now

The links of `ravi link` belong to the installation of the `ravi login` session. Until they move to the installation's
own credential, the daemon reads its document with the operator's session, which needs `ravi.admin`. The cut waits for
that move, so the daemon never depends on one person's session.

## Why Unknown Fields Are Refused

The daemon cannot tell a new field that grants from one that takes away. Refusing what it does not understand keeps a
newer Console from granting more than it meant on an older daemon.
