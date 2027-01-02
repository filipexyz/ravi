---
id: console/managed-runtime/installations
title: "Organization Installation Identity Why"
kind: why
domain: console
capability: managed-runtime
feature: installations
owners:
  - ravi-console
status: draft
normative: false
---

# Why

## Why The Installation Belongs To The Organization

Today an installation enters an organization because a person ran `ravi login`.
A customer installation created under an operator's login dies with that login,
and Console knows the customer by accident. Moving `user_id` to nullable and
adding `subject_type` makes the machine an organization asset with its own
credential, while person logins keep their existing path unchanged.

A person can still be the one who creates the installation; that is recorded in
the bootstrap token's `created_by_user_id` and in audit, not in the
installation's ongoing identity.

## Why A Single-Use Bootstrap Token

The desired state has to reach a machine that has no person in front of it. A
long-lived installation token shipped in an image is a standing secret. A
single-use, short-lived bootstrap token gives the operator one safe handoff,
then the machine holds its own rotating credential.

## Why Console Stores Desired And Observed, Not Secrets

The installation must be self-configuring, but Console must not become a
provider secret broker or a log store. Storing the desired manifest and a
derived summary lets Console show state without owning the customer's provider
tokens, messages, prompts, or tool payloads.

## Why `decommissioned` Is A Tombstone

`revoked` is reversible for a person's computer: a new `ravi login` can bring it
back. An organization installation must not come back that way. Keeping the
machine fingerprint hash and refusing bootstrap for the same fingerprint makes
revocation durable without storing the raw machine key.

## Why Drift Is Explicit

`healthy` only means something when it is compared with the desired hash. If
the installation reports `healthy` while its `applied_hash` differs, the truth
is `drifted`. That keeps the screen honest and gives the reconciler a concrete
signal instead of a status word.
