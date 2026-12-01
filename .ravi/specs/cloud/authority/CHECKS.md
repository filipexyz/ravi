---
id: cloud/authority
title: Console Authority Document Checks
kind: checks
domain: cloud
capability: authority
status: draft
normative: false
owners:
  - ravi-dev
---

# Console Authority Document Checks

## Verification (`authority-document.test.ts`)

- A document signed like the Console verifies; another installation (in `aud` or in the content), a forged signature,
  an unpublished key, a wrong `typ` or issuer, an expired document and one valid for more than an hour are refused.
- A document with `subject` is refused as `subject_document`.
- Unknown fields in the content or in a person are refused; `ver` and `epoch` must be positive integers.
- A document issued more than five minutes ahead of the daemon's clock is refused (`issued_in_future`). Its message names
  the gap and asks to check this machine's clock.
- `compareWithHeld`: a higher version or epoch replaces; a lower version only with a higher epoch; the same version
  with other content is `version_reused`; a re-signature replaces only with a later expiry.

## Reader (`authority-reader.test.ts`)

- The document read sends the session's token and `If-None-Match`, and never `x-ravi-actor-contact`.
- An older version after a newer one is refused and the newer one stays; a per-person document leaves nothing kept.
- After a restart the copy on disk keeps the version floor even once expired; a copy that does not verify is ignored.
- An expired token is refreshed once; a `ravi login` to another account during the refresh is never overwritten.
- A rotated key is fetched again once; failures back off from 30 seconds to five minutes and keep what is held.
- A login to another installation drops what was held.
- A document that expires while it is being read is refused. Expiry is checked again after the signature check, right before
  the document is kept.
- A failed write to disk fails the read and is retried until it lands, also after a 304.
- Stopping does not wait on a Console that does not answer.
- A copy on disk signed by a key the Console does not publish is ignored, even with that key in the file (format 1).
- After a restart the copy on disk counts for nothing until the Console's keys are fetched; then it is adopted.
- Without a `ravi login` the reader looks again every 30 seconds and makes no request.
- A write still pending is tried again before the login moves to another installation.
- An older document kept on disk with the current ETag gets no 304: the first read after adopting a copy sends no
  `If-None-Match`; later reads send the ETag the Console sent.

## Status (`authority-status.test.ts`, `authority.test.ts`)

- After every read, a failed one included, the reader writes the status file.
- `current`, `expiring` (20 minutes or less), `no_document` (none, or expired since the file was written), `no_login`
  and `not_reading` (no file, a file older than ten minutes or more than five minutes ahead, or one that is not a
  status) are told apart. A failed write leaves no temporary file behind.
- `ravi authority status` prints the version, expiry, counts and last reads of a current document, and the last error
  when there is no document.

## Parity (`authority-capabilities.test.ts`, `authority-parity.test.ts`, `authority.test.ts`, `runtime-request-context.test.ts`, `router.test.ts`)

- The map covers every Console action; every group it names exists in the command registry under the name the gate
  checks, and every registry group is in exactly one action or declared admin-only. `ravi.exec` holds no system
  admin, no arbitrary command, no management group and no contact write; each manage action opens its groups and
  resources; only `ravi.admin` holds system admin and arbitrary commands; unknown actions give nothing.
- `ravi.exec` opens neither the groups that reach people outside a turn (`mail_outbox`, `media`, `pages_password`,
  now in `ravi.channels.manage`) nor paid agent runs (`cloud_agents`, `cloud_runs`, `devin_sessions`, now in
  `ravi.agents.manage`).
- Every command an action opens passes both gates (scope and command access, through the gate's own candidates) with
  that action's capabilities, or is one of `CONCRETE_ONLY_COMMANDS`, which match the commands marked
  `requireConcreteResource` exactly.
- `contactTurnAuthority` gives the same capabilities as a live turn of that contact in that chat.
- An unlinked person loses everything; a linked person gets their actions cut by the agent's ceiling; power the person
  does not have today, a `deny_*` of today included, is reported as a gain. A capability a `deny_*` of today withholds
  is neither listed for today nor a loss.
- One row per person, agent and chat with the latest activity; sessions without a chat are counted, not compared.
- Jobs keep running only under a linked owner or the operator; disabled jobs are not counted as stopping.
- Only contacts seen in the window are listed; agents and older activity are not.
- With no `ravi login`, the command reads the real database and says why it has no document.
- With a gain, the output says only Luís accepts it, in writing and row by row.
