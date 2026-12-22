---
id: cloud/authority
title: Console Authority Document
kind: capability
domain: cloud
capability: authority
tags:
  - cloud
  - console
  - authorization
  - ravi-link
applies_to:
  - src/cloud-auth/authority-document.ts
  - src/cloud-auth/authority-reader.ts
  - src/cloud-auth/authority-status.ts
  - src/cli/commands/authority.ts
  - src/cloud-auth/authority-capabilities.ts
  - src/cloud-auth/authority-parity.ts
  - src/runtime/runtime-request-context.ts
  - src/cloud-auth/client.ts
  - src/daemon.ts
owners:
  - ravi-dev
status: draft
normative: true
---

# Console Authority Document

## Intent

Only a person who linked their channel identity to their Console account (`ravi link`) may make this installation
act, and what they may do is what their organization role says. The Console is the only source of identity and roles:
it signs one document per installation (spec `console/authority` in ravi-console) and the daemon verifies it and keeps
the newest valid copy. No command or turn calls the Console to decide.

This capability is the reader. Nothing decides from the document yet: the decision moves to it in a later change,
after the parity report is accepted and after `ravi link` points at the installation credential.

## Rules

1. The daemon reads `GET /api/cli/authority/document` every 30 seconds with `If-None-Match`, on the operator's
   `ravi login` session. It never sends `x-ravi-actor-contact` on this route: the read is for the installation, not
   for a turn's author.
2. A document is used only when all of this holds; otherwise it is refused and the copy held stays:
   - the JWS verifies with EdDSA against a key from `GET /api/cli/authority/jwks` (Ed25519 public keys with a key id;
     anything else is ignored), with header `typ` `ravi-authority+jws`;
   - `iss` is `ravi-console`, and `aud` and `doc.installationId` are the installation of the `ravi login` session;
   - `iat` and `exp` are integers, `iat` is at most five minutes ahead of the daemon's clock, `exp` is at most one
     hour after `iat` and still in the future when the document is checked, after the waits for it and for the keys,
     and once more right before it is kept;
   - `ver` and `epoch` are positive integers;
   - `doc` has no `subject`: a document issued to one person's `ravi login` session holds only that person's entries
     and is never the installation's (the Console answers with the whole document only when the session's role holds
     `ravi.admin`);
   - `doc` is format 1 with no field the daemon does not know. A field it does not understand could be one that takes
     power away.
3. A document replaces the one held only when it is newer: a higher `epoch`, or the same `epoch` and a higher `ver`.
   The same `ver` with different content is refused (`version_reused`); the same `ver` and content replaces only with
   a later `exp`. A restore of the Console from backup raises `epoch`, which is the only way a lower `ver` is accepted.
4. The newest document is kept on disk, user-only, next to the `ravi login` credentials
   (`<state>/cloud-auth/authority/<installation>.json`, format 2: the signed document and its ETag, no key). After a
   restart, or a login to another installation, the copy counts for nothing (not as the document, not as the version
   floor) until it verifies against keys fetched from the Console: nothing kept on disk is a trust anchor, and a key
   kept next to the copy by format 1 is ignored. Once verified, an expired copy is never used to decide, but it keeps
   the version floor of rule 3. The ETag kept with the copy is not signed and is never sent: the first read
   after adopting a copy sends no `If-None-Match`, and only an ETag the Console sent to this process is sent back. A failed write fails the read and is retried on every later read, a 304 included,
   until it lands, so the floor on disk never stays behind what the daemon accepted.
5. When the login moves to another installation, a write still pending for the previous one is tried once more, then
   what was held for it is dropped and the backoff starts over.
6. Keys are cached for five minutes; a document signed by a key not in the cache fetches the keys once more (a
   rotation).
7. An expired access token is refreshed once. The refreshed session is written, or a dead one deleted, only while it is
   still the active session, so a `ravi login` to another account in between is never undone.
8. On failure the reader keeps what it holds and backs off: 30 seconds, doubling, up to five minutes. It logs when the
   failure changes, not on every read. Each Console request gives up after 10 seconds, and stopping waits at most 2
   seconds for a read in flight, so the daemon's shutdown never waits on the Console. Without a `ravi login` there is no request to
   make: the reader looks again every 30 seconds, so a new login is read within 30 seconds.
9. After every read, whatever its result, the reader writes `<state>/cloud-auth/authority/status.json`: the
   installation, the version, epoch, validity, key id and counts of the document held (never its people or content),
   the last attempt and the last good read, the failures in a row and the last error. A failed write is logged once and
   never fails the read. `ravi authority status [--json]` reads that file and reports `current`, `expiring` (20
   minutes or less left: the Console re-signs well before, so reads are failing), `no_document`, `no_login` or
   `not_reading` (no file; none written for ten minutes, which covers the longest backoff and one slow read; or one
   written more than five minutes ahead of this clock: the daemon is down or predates the reader). It decides nothing.
   A failed write of the status or of the copy leaves no temporary file behind.

10. The map from the Console's Ravi actions to capabilities is fixed in code (`authority-capabilities.ts`, version 1).
    After the cut a linked person's power on a turn will be the capabilities of their actions cut by the agent's
    ceiling in that chat, the intersection the runtime already applies to chat grants. The command gate matches a group
    by its exact name with the segments joined by `_` (`channels_backend`), so the map names every group of the
    command registry that way: each in exactly one action, or in `ADMIN_ONLY_GROUPS` (only `ravi.admin`, through
    system admin), and a test holds the lists to the registry. `ravi.exec` makes the agent act (its tools and skills,
    the groups of its own work, the baseline Bases reads) with no system admin, no arbitrary command and no
    management. Decision of 28/11: when in doubt `ravi.exec` stays smaller, so reaching people outside a turn
    (`mail_outbox`, `media`, `pages_password`) belongs to `ravi.channels.manage`, and paid agent runs (`cloud_agents`,
    `cloud_runs`, `devin_sessions`) to `ravi.agents.manage`. Each `.manage` action opens its groups and the resources
    its commands ask for (`cron`, `triggers`, `sessions.conversations`, and `write_contacts` for contact writes); only
    `ravi.admin` holds system admin and arbitrary commands. A command is opened only when it passes both gates: the
    scope gate and the command access gate, which ignores a group grant for a command that retired it (`ravi
    projects`, opened through `cloud.projects`) and asks a command marked `requireConcreteResource` for its concrete
    resource. Those commands are listed in `CONCRETE_ONLY_COMMANDS`: no action opens them, and they keep working only
    by an explicit grant on that resource. A test runs every command an action opens through both gates.
11. `ravi authority parity [--days 30] [--json]` is read-only: it writes nothing. In the daemon it compares against
    the reader's document; from the operator's terminal, which runs commands in its own process, against the copy the
    daemon keeps, verified now against keys fetched from the Console (an expired or unverifiable copy is no document,
    and the report says why). For every contact seen in a session in that window, on each agent and chat, it compares
    the capabilities a live turn of that person gets today (`contactTurnAuthority`, the same computation as a live
    turn, with no relay, automation or observation; a capability a `deny_*` of that turn withholds is not theirs) with
    what rule 10 gives them from that document: nothing when the person is not linked. It lists gains (allowed after,
    not today), losses, the active people with no link, and the crons and triggers whose owner could not run them
    after the cut (no owner, an owner that is not a person, or a person with no link). Before the cut every gain is
    either removed (the role in the Console is wrong) or accepted by Luís in writing, row by row, and by nobody else (not
    the orchestrating session, not a thread); Luís also accepts the losses. The report says so whenever it has a gain.

## Boundaries

- The copy on disk is never a trust anchor: it counts only once it verifies against keys fetched from the Console over
  TLS. A process that can write the state directory can still delete the copy, or put back an older document the
  Console really signed, which lowers the version floor after a restart. It cannot make the daemon hold a document the
  Console did not sign.
- With the Console down since the daemon started, the reader holds nothing, even with a valid copy on disk. Whether
  the cut may use that copy offline, and for how long, is decided in the design of the cut, not here.
- A daemon whose clock is more than five minutes behind the Console refuses every document (`issued_in_future`,
  whose message names the gap and asks to check the clock; `ravi authority status` shows it). The tolerance stays at
  five minutes: a wider one would let a document dated ahead stay valid for longer, and a host that far off must fix
  its clock (NTP), which the cut lists as a check on every installation.
- Key rotation keeps the version floor in effect. The Console re-signs with the new key on the first read after the
  switch (it reuses a signed copy only while its key is the current one), so a daemon that keeps reading holds a copy
  signed by the new key within one read. The rotation procedure keeps the retired key published for an hour after the
  switch, so a copy signed by a key the Console no longer publishes exists only on a daemon that read nothing for that
  whole hour. Any document the daemon can still accept verifies with a published key, so it was signed after the
  switch, and the Console's versions only grow: the dropped floor would not refuse any of them. Keeping a floor that no
  published key verifies would let a writer of the state directory raise it and refuse every real document, which is
  the local denial of service the review of #1079 removed.
- An installation whose `ravi login` session lacks `ravi.admin` gets only per-person documents, which are refused: its
  reader holds nothing.
