# Runbook

## Read what the local source decides

```bash
ravi permissions show <contact> --chat <canonical-chat-id> --agent <agent-id>
```

One sentence: how many capabilities the person gets in that chat with that agent, from which sources, and whether
break-glass is held, withheld or absent. Pass the canonical chat id (`ravi chats list --json`), not the channel's raw id.

## Count what this installation holds, and where code still decides

```bash
ravi permissions inventory            # data: owners, agents, grants, contacts (counts only)
ravi permissions inventory --code     # also the five families of code that decide permission, per file
```

`--code` is for the operator terminal and needs a source checkout (run it inside the repository or pass `--root <dir>`; the root must hold `src/permissions/source/`). Its counts are every line that matches, imports and comments included. Run the data inventory on every
installation before turning on any `permissions.source.<area>` flag: `owners.withOwnerTag` must be at least 1.

## A flag `permissions.source.<area>`

Every area is `legacy` and stays that way until the PR that migrates the area. Do not set one by hand. If one was set
to `source`, remove it with `ravi settings delete permissions.source.<area>` from the operator terminal; the area
returns to the code that decides today.

## `AUTHORITY_UNAVAILABLE`

The local read failed; the message carries the cause. Nothing was decided. Retry; if it repeats, run `ravi doctor`
and read `ravi daemon logs`. It is never safe to treat it as "no permission".

## `architecture.test.ts` fails

The message lists the files that read or decide permission outside `src/permissions/source/` beyond the baseline. Do
not add to the baseline to make it pass: ask `PermissionSource.decide()` instead, or move the code behind the source.
When a PR moved code behind the source, lower the baseline in the same PR:

```bash
bun scripts/permission-code-baseline.ts --update
```

Raising a count (`--update --allow-raise`) is for the rare change that cannot wait for its area to migrate, and the PR
body says why.

## What permission did a turn run with

```bash
ravi sessions trace <session> --only permissions.decision
```

The `permissions.decision` event of the turn has the hash, the counts, the sources and the break-glass state. To see
the capabilities behind a hash, ask `ravi permissions show <contact> --chat <chat> --agent <agent>` and compare hashes.

## Before turning on an area: the replay

```bash
ravi permissions diff --replay --days 30
```

The area may move behind the source only with zero `different`, zero `unavailable` and zero `missingDecision` in the window, `windowCovered` true (the report says "the recording covers X of Y days" when it is not: wait, do not move) and `truncated` false (raise `--days` down or run on a quieter window) (`NO DECISION RECORDED` lines are turns whose decision was never written: look at the daemon log for the cause). A `different` line
names the agent, person and chat and the two hashes: `ravi permissions show <person> --chat <chat> --agent <agent>`
tells what the source decides now, and `ravi sessions trace <session> --only permissions.decision` what the turn ran with.

Limits to remember: only the LAST decision of each (agent, person, chat) is compared, and its hash is the one computed when that turn started. The 20 000 limit bounds the RESULTS the replay reads (past it the report says `truncated`), not the work: the list of turns without a decision can still examine every candidate request of the window when none is missing. The queries read through `idx_session_events_permission_replay` (`event_type`, `timestamp`; pinned with `INDEXED BY`): before it, listing the turns without a decision walked every row of 30 days (6.5 s on a 348k-row database) and blocked the daemon; no cost guarantee beyond that is made, so run it from the terminal, not in a loop.

## Turning on the `gateway` area (operator only)

Do not turn it on from a PR or an agent. The parity replay does NOT measure this area: it compares the hash of the
person-turn decision, not the `snapshot-any` questions these two checks ask. For `gateway` the proof is that the source
and the old code use the same matcher over the same list (`gateway-equivalence.test.ts`, 18 snapshots); run
`ravi permissions diff --replay --days 30` only as a general sanity check of the source. From the operator terminal:

```bash
ravi settings set permissions.source.gateway source     # on
ravi settings delete permissions.source.gateway          # back to the old code, immediately
```

The checks that move are the `media send` availability on a session's actions, the Knowledge section of the system
prompt, the mailbox access checks (read, search, send, manage a mailbox, sync or manage a mail provider) and the calendar
grant checks (the calendar's ownership, public visibility and membership rules stay in the calendar code). A source that cannot answer refuses (the media action shows as unavailable, the Knowledge section is not added)
and logs `The permission source could not answer a snapshot check; refusing`. The mailbox and calendar checks do not refuse quietly: a source that cannot answer raises `AUTHORITY_UNAVAILABLE` with its cause (logged as `The permission source could not answer a resource check`), so the command reports an unavailable authority, not a denial.

First boot after the release that adds `idx_session_events_permission_replay`: the daemon builds the index under the migration lock. Measured proxies on the real `ravi.db` (4 GB, 352 548 events): a full table scan that reads only `event_type` and `timestamp` takes 0.16 s (the wide payloads sit in overflow pages the scan skips), and building the same index on a 352 548-row table takes 0.13 s. Expect well under a few seconds; the real build was not run on the 4 GB file (no disk for a copy), so confirm on the first boot with `ravi daemon logs`.

A `NO USABLE DECISION (the turn's request could not be read, so its origin is unknown)` line blocks the criterion until it is looked at: an unreadable request may belong to a turn that was never a person turn, and the replay prefers a false red to a false green. A `decision_unreadable` line is reported from the decision event itself, even when its turn has no request in the window.
