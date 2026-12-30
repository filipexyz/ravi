---
id: cloud/console-control
title: Console Control Through the Gateway
kind: capability
domain: cloud
capability: console-control
tags:
  - cloud
  - console
  - gateway
  - authority
applies_to:
  - src/console-control/credential.ts
  - src/console-control/eligibility.ts
  - src/console-control/classification.json
  - src/console-control/relay.ts
  - src/console-control/console-link.ts
  - src/console-control/start.ts
  - src/cli/commands/console-control.ts
  - src/daemon.ts
  - src/cli/command-access.ts
  - src/cli/caller-cwd.ts
  - src/router/router-db.ts
  - src/cloud-auth/authority-capabilities.ts
  - src/sdk/gateway/dispatcher.ts
  - src/cli/audit.ts
  - src/triggers/runner.ts
owners:
  - ravi-dev
status: draft
normative: true
---

# Console Control Through the Gateway

The Console is one more client of an installation's gateway, with no authority of its own. Ravi is complete without a
Console, and connecting one does not give it control.

This first slice is read-only: the Console reads the installation's state through the gateway (status, lists, details,
history) and changes nothing. Writing comes back in its own slice, where every effect the Console starts, including what
wakes an agent indirectly, runs as the Console member with that member's power, never the owner's.

## Rules

1. Control is off unless the owner turns it on at the host terminal with `ravi console control on --execute`, at an
   interactive terminal. An agent turn, an app, a call that came through the gateway and a non-interactive process MUST
   be refused (`CONTROL_TERMINAL_ONLY`). The command is `@CliOnly`: it is not on the gateway.
2. `on` issues one runtime context of kind `console-control`, technical agent `console-control` (never `bootstrap`, whose
   relays count as the owner's), capability `admin:system:*`, living 6 hours; the relay renews it (compare-and-set, never reviving a revoked or expired
   one) while control is live and bound to the same login. `status` shows when it ends.
   Issuing again revokes every other live control root: there is one per installation.
3. The key is written to `console-control.json` in the state directory, mode 0600, and is never sent to the Console.
4. Control is bound to the Console login that was current at `on` (Console URL, installation, organization, user,
   `loginId`). A logout or a different login ends it: the relay revokes that generation on its next round, and the link
   sends nothing under another login, before or after a renewal. A renewal of the same login keeps it. `status` reports
   the mismatch and changes nothing.
5. `off` revokes every live control root with its whole lineage and removes the file. It needs neither the file nor a
   readable Console login. The gateway refuses the old key on the next call (401).
6. While control is live, the daemon's relay asks the Console for calls over an outbound connection (no listening port)
   and sends each one to the local gateway with the control key as the only authority: no caller cwd, no forwarded
   header. While control is off, the relay does not contact the Console. `off`, a new `on` or another login while it waits
   cuts the wait; a call that arrives then is dropped: not dispatched, not answered.
7. The relay admits a call only when it is a POST on a gateway command path, at most 64 KiB, without a `cwd` protocol
   field, sent for the current control id, at most 120 s old, and the command is `allow` in `classification.json`.
   Everything else is answered with a refusal and never dispatched. Only JSON or text answers go back.
8. `classification.json` has one entry per gateway command (`allow` or `refuse:<reason>`). A command missing from it is
   refused. Only `read` commands proved by an effect test through the real gateway are allowed (today: `sessions`,
   `agents`, `chats`, `tasks`, `cron`, `triggers` and `decisions` `list`): no row changes, no state file changes, the key
   never in the answer. Every other read is `not-demonstrated` until it has that proof; every write is `write`. Reads that
   return a key, a bearer link (group invite, meeting link, protected page link) or raw provider transcripts are
   `credential`. Under the control key no file path named by the caller is read or written (`assertCallerFileAccess`);
   a command that reads host files by its own design (transcripts, skills, specs) is not on the list. The classification
   is a judgment checked by the effect test, not by the `read` label alone; the allowlist also requires `read` in
   production.
12. A command run under the control key is audited with provenance `console-control`, and no trigger turns that audit
    event into agent work.
9. The same allowlist holds wherever the control key authenticates: the shared command authorization refuses a refused
   or unclassified command for a `console-control` context, so the key used directly on the gateway gets the same answer
   as through the relay.
10. Behind the allowlist, the control identity is a remote caller: break-glass grants, owner claim codes, shell cron jobs
    and shell triggers refuse it.
11. A gateway failure after dispatch is answered as "may have run" and is not retried by the relay.

## Not part of this contract

- The Console routes that queue calls and the member roles that may send them (Console side).
- Recording the Console member in the gateway's audit event; the relay logs it (`console.relay.call`).
