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
