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
installation before installing a release that moves a caller: `owners.withOwnerTag` must be at least 1.

## There is no flag

A migration is not an interruptor in production: the caller that moves has its old code deleted in the same delivery,
and the protection is the inventory before the release plus the proof in the tests. A `permissions.source.*` setting
that survived from an earlier build does nothing; remove it with `ravi settings delete permissions.source.<area>` from
the operator terminal.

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

The area may move behind the source only when the report says `readyToMove`: at least one turn compared, zero `different`, zero `unavailable` and zero `missingDecision` in the window, `windowCovered` true (the report says "the recording covers X of Y days" when it is not: wait, do not move) and `truncated` false (use a shorter window or run it on a quieter one). "nothing compared" is not a pass: a window whose person turns were all left out, or that holds none, proves nothing. `NO USABLE DECISION` lines are turns whose decision was never written or cannot be read: look at the daemon log for the cause. A `different` line
names the agent, person and chat and the two hashes: `ravi permissions show <person> --chat <chat> --agent <agent>`
tells what the source decides now, and `ravi sessions trace <session> --only permissions.decision` what the turn ran with.

Limits to remember: only the LAST decision of each (agent, person, chat) is compared, and its hash is the one computed when that turn started. The 20 000 limit bounds the RESULTS the replay reads (past it the report says `truncated`), not the work: the list of turns without a decision can still examine every candidate request of the window when none is missing. The queries read through `idx_session_events_permission_replay` (`event_type`, `timestamp`; pinned with `INDEXED BY`): before it, listing the turns without a decision walked every row of 30 days (6.5 s on a 348k-row database) and blocked the daemon; no cost guarantee beyond that is made, so run it from the terminal, not in a loop.

## Gateway checks and `AUTHORITY_UNAVAILABLE` in a command

`media send` availability on a session's actions, the Knowledge section of the system prompt, the mailbox checks and the
calendar grant checks are decided by the permission source. If it cannot answer, the media action shows as unavailable
and the Knowledge section is not added (logged as `The permission source could not answer a snapshot check; refusing`),
and a mailbox or calendar command raises `AUTHORITY_UNAVAILABLE` with its cause, so it reports an unavailable
authority, not a denial. The parity replay does not measure these checks.

A line "N turn(s) with a task barrier left out of the comparison" is not a finding: those turns carry the capabilities of the task the session runs for, built from the session, which the replay cannot rebuild from ids. They are counted, never compared.
