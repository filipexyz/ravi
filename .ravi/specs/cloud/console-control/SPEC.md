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
  - src/console-control/reads.ts
  - src/console-control/gateway-boundary.ts
  - src/sdk/gateway/server.ts
  - src/sdk/gateway/streaming/handler.ts
  - src/tags/tag-db.ts
  - src/console-control/relay.ts
  - src/console-control/console-link.ts
  - src/console-control/activation.ts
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

This first slice is read-only and short: the Console runs four list reads, chosen by hand and each proved by a test, and
changes nothing. Writing comes back in its own slice, where every effect the Console starts, including what
wakes an agent indirectly, runs as the Console member with that member's power, never the owner's.

## Rules

1. Control is off unless the owner turns it on at the host terminal with `ravi console control on --execute`, at an
   interactive terminal. An agent turn, an app, a call that came through the gateway and a non-interactive process MUST
   be refused (`CONTROL_TERMINAL_ONLY`). The command is `@CliOnly`: it is not on the gateway. Without `--execute`, `on`
   shows the plan: exactly the reads and the fields of each item the Console will see (from the contract), and what
   never comes back.
2. `on` issues one runtime context of kind `console-control`, technical agent `console-control` (never `bootstrap`, whose
   relays count as the owner's), capability `admin:system:*`, living 6 hours. The technical agent is created with its
   mark and no tools in one write transaction (row, mark and profile land together or not at all), and works in its own folder of the state directory (`console-control-agent/`, 0700,
   created by Ravi; anything else already sitting there, a link included, is refused). It goes away with `off`, with another
   login detected by the relay (under the lock, and only for the generation the relay observed: an `on` that landed
   meanwhile is never touched), with the Console answering that its generation ended (410 `CONTROL_ENDED`, same
   condition), with an `on` that failed after preparing it (refused, unreachable, cancelled, or a publish that failed),
   and with the next `on`. An expired or
   revoked key only stops serving: the relay cleans nothing then (a second look could see a newer `on`). The mark is
   read again and the agent's data deleted in one write transaction,
   so an agent the normal agent commands replaced or unmarked meanwhile is kept. An agent of that name Ravi did not
   create is neither taken over nor deleted. The
   context lives the relay renews it (compare-and-set, never reviving a revoked or expired
   one) while control is live and bound to the same login. `status` shows when it ends.
   Issuing again revokes every other live control root: there is one per installation.
3. The key is written to `console-control.json` (version 2) in the state directory, mode 0600, and is never sent to the
   Console. The Console owns the order of control generations: `on` first prepares the credential and writes the file
   with no generation (not live: the relay ignores it), then asks the Console for the current generation and activates
   the next one by compare-and-set, and only then publishes the file with the generation the Console assigned. The
   control lock is held for the local steps, never across the network, so `off` is never blocked by a slow Console.
   Two `on` on the same host never overlap: each holds its own on-lock (a separate file lock) for its whole run, and a
   second `on` meanwhile waits up to 5 s and then fails, changing nothing; `off` does not take it. After the Console answered the current generation and
   before activating, `on` checks under the control lock that its prepared control is still the one on file, live and
   unpublished; when an `off` replaced it meanwhile, `on` stops there, without asking the Console to activate anything.
   A lost answer is repeated once with the same request (the Console answers it with the same generation). When the
   Console refuses (`CONTROL_SUPERSEDED`: another `on` for this installation won) or cannot be reached, `on` fails, the
   prepared credential is revoked and nothing is live; after a lost answer it also tells the Console to end that exact
   generation, best effort. When an `off` replaced the prepared control while the Console activated, the publish step
   refuses and `on` ends its own activation on the Console. When the publish step itself fails after the activation
   (the file cannot be written), `on` fails with the cause, revokes the prepared root first (even when the file can no
   longer be read or removed), removes the file and agent if the file still names it, and tells the Console to end that
   exact generation, outside the lock, best effort. Every failed `on` reports whether its prepared credential was revoked;
   when it was not, `on` says the credential may still be valid and points to `ravi console control off`. Waits on the
   Console (reading the generation, activating it, and any login renewal they trigger) end at their own deadline; a
   renewal already under way runs on and stores its rotated token. A version 1 file (before generations) is read
   as control off; `off` and the next `on` still revoke its root by kind.
4. Control is bound to the Console login that was current at `on` (Console URL, installation, organization, user,
   `loginId`). A proven logout (no saved login selection) or a different login ends it: the relay revokes that
   generation on its next round, and the link sends nothing under another login, before or after a renewal. A renewal
   of the same login keeps it. A login that cannot be read now (a selection that is not readable, or a selected login
   the secret store does not give back, such as a keychain locked after sleep) is uncertain, not a logout: control stays
   as it is, not revoked and not renewed, the relay takes no call that round and reads it again on the next. `status`
   reports the mismatch and changes nothing.
5. `off` revokes every live control root with its whole lineage and removes the file. It needs neither the file nor a
   readable Console login. The gateway refuses the old key on the next call (401). Under the same lock as the
   revocation, `off` captures the published generation the file named (control id, generation, login); after the local
   switch, and never holding it, it tells the Console to end exactly that generation, best effort (5 s, same login);
   `consoleNotified` says whether it heard. A control published after that point is never named by the notice. The
   local revocations of the next `on`, of a logout or another login, and of an expired key never tell the Console: the
   next activation replaces the generation there, and a generation that stops polling admits nothing after 60 s.
6. While control is live, the daemon's relay asks the Console for calls over an outbound connection (no listening port)
   and sends each one to the local gateway with the control key as the only authority: no caller cwd, no forwarded
   header. Each poll names the control id and the generation held. While control is off, or prepared but not published,
   the relay does not contact the Console. `off`, a new `on` or another login while it waits cuts the wait; a call that
   arrives then is dropped: not dispatched, not answered. When the Console answers that the generation was replaced or
   ended (410 `CONTROL_ENDED`), the relay ends that generation here (only if the file still names it: a newer control
   on this host is left as it is), sends no notice, and does not ask again for it.
7. The relay admits a call only when it is a POST on a gateway command path without a query string, at most 64 KiB,
   sent for the current control id and generation, at most 120 s old and at most 30 s ahead of the local clock (allowed clock skew), and
   the command is on the short list in `eligibility.ts`. Everything else is answered with a refusal and never
   dispatched. The read contract (rule 8) is the gateway's, not the relay's: whoever holds the key, through the relay or
   straight to the gateway, the body must be a JSON object of that read's `input` keys only, each a string of at most
   200 characters, a number or a boolean, or it is refused (`INVALID_REQUEST`) before the command runs. No read takes a
   free-text search (`chats --query`), raw provider data (`--include-raw`), field selection, live state or a protocol
   field such as `cwd`.
8. What comes back is the read's contract (`CONSOLE_CONTROL_READS` in `eligibility.ts`), applied once, by the gateway,
   as soon as the request is known to come under a `console-control` key (`gateway-boundary.ts`, with `reads.ts`):
   `{ total, items }` with only the `fields` the read names, and only where the value is a string, number, boolean or
   null. `chats list` returns chat metadata only: no message content, media link, title, chat metadata or provenance, so
   a group invite link that arrived as the last message never leaves the host. Message text, titles, questions and answers, configuration, provenance and pagination commands never leave the
   host. An error keeps its status and code only; an answer that is not the expected JSON becomes an error. The answer
   body, measured as it travels (JSON-escaped in the answer envelope), is at most 8 MiB on both sides; larger becomes the
   short error `ANSWER_TOO_LARGE`. `sessions list` returns no session name (a name can echo a group's title). The reads
   look tags up, and a first tag read would migrate the tag store: the daemon prepares that store at boot, before the
   relay starts, and until it is prepared in the process every read under the key is refused (`STATE_NOT_READY`) and
   leaves it as it was. The Console holds a copy of the contract, checked equal by a test, and refuses without
   storing an answer outside it.
9. The list is short and written by hand: `agents`, `chats`, `routes` and `sessions` `list`. Every
   other command is refused, including any command added later; nothing becomes eligible by default. A listed command
   must still be a `read` in production. Each listed read is run by a test through the real gateway under the control
   key, on the stores the daemon prepares at boot, with a row in every table it reads and secrets seeded where the
   state keeps them (another context's key, an adapter's configured environment value), once with an empty body and
   once with every filter its contract admits. It must change no database row and no state file, return neither the
   control key nor a seeded secret, publish only its own audit event, and, cut to the contract, leave no prompt or
   message text; on the empty body the seeded row comes back. A known write run through the same gateway is caught by
   the same comparison (control). Under the control key no file path named by the caller is read or
   written (`assertCallerFileAccess`).
   Left off, with the reason: `daemon status` and `channels status` run `pm2` and read its process list; `agents show`
   can read a remote library catalog; `sessions info` returns adapter definitions with their environment; `cron` and
   `triggers` return stored messages and shell commands verbatim; `instances` returns channel configuration; `tasks` and `decisions` (`list` and every read that reaches a task) can, as the
   first task read of a process, run the task schema migrations, which write. No read on the list reaches the task
   schema. Tasks and decisions come back in a slice of their own, with the task schema prepared at boot and a read that
   refuses, without writing, when it is not.
10. A command run under the control key is audited with provenance `console-control`, and no trigger turns that audit
    event into agent work.
11. The same allowlist holds wherever the control key authenticates: the shared command authorization refuses any command
   off the list for a `console-control` context, so the key used directly on the gateway gets the same answer
   as through the relay.
12. Behind the allowlist, the control identity is a remote caller: break-glass grants, owner claim codes, shell cron jobs
    and shell triggers refuse it.
13. A gateway failure after dispatch is answered as "may have run" and is not retried by the relay.

## Not part of this contract

- The Console routes that queue calls and the member roles that may send them: they are the Console's contract,
  `console/installation-gateway` in `apps/console/.ravi/specs/`.
- Recording the Console member in the gateway's audit event; the relay logs it (`console.relay.call`).
