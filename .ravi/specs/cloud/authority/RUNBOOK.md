---
id: cloud/authority
title: Console Authority Document Runbook
kind: runbook
domain: cloud
capability: authority
status: draft
normative: false
owners:
  - ravi-dev
---

# Console Authority Document Runbook

## What The Reader Holds

- Daemon log, scope `cloud-auth:authority`: `Authority document updated` with version, epoch and the number of people;
  `Authority document read failed` with the code and reason when the failure changes.
- The copy kept: `<state>/cloud-auth/authority/<installation>.json` (`jws`, `etag`, `key`).

## Common Failures

- `SERVER_UNAVAILABLE` with reason `authority_not_configured`: the Console has no signing key. Configure
  `RAVI_AUTHORITY_SIGNING_KEY` on the Console and check `GET /api/cli/authority/health`.
- `AUTHORITY_DOCUMENT_REFUSED` with reason `subject_document`: the `ravi login` session's role lacks `ravi.admin`, so
  the Console sends only that person's entries. Log in with an owner or admin of the organization.
- Reason `older_version`: the Console served a lower version than the one held. After a restore from backup the
  Console must raise the epoch. Do not delete the kept copy to get past it unless the Console's epoch was checked.
- `AUTH_REQUIRED`: no `ravi login` on this machine.

## Parity Report (before the cut)

- Run `ravi authority parity` on every installation (the operator's machine and each client), once the Console has a
  signing key and the reader holds a document (`ravi authority status` says `current`). With `--json` the full rows
  come out, including every capability today and after.
- Read the summary first: pairs that would gain power. Each gain is resolved one of two ways before the cut: the role in
  the Console is wrong and is fixed (or the map, rule 10, if every row shows the same gain), or the gain is intended
  and Luís accepts it in writing, row by row: only his own written word, never the orchestrating session or a thread.
  A linked person in a chat whose grants give them nothing today shows a
  gain by design: that is the second case, not an error.
- The losses and the people with no link go to Luís. Whoever must keep their power runs `ravi link` before the cut.
- The jobs that stop need an owner with a link before the cut (the owner of a job is whoever last changed what it
  runs), or are retired.
