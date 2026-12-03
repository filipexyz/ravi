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
