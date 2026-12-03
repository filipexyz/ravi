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

## Turning on the `gateway` area (operator only)

Do not turn it on from a PR or an agent. From the operator terminal, after `ravi permissions diff --replay --days 30`
shows zero `different`, zero `unavailable` and zero `missingDecision`:

```bash
ravi settings set permissions.source.gateway source     # on
ravi settings delete permissions.source.gateway          # back to the old code, immediately
```

The checks that move are the `media send` availability on a session's actions and the Knowledge section of the system
prompt. A source that cannot answer refuses (the media action shows as unavailable, the Knowledge section is not added)
and logs `The permission source could not answer a snapshot check; refusing`.
