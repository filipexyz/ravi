# Runbook

## Read what the local source decides

The local source is not wired to any caller yet. To see what a live turn of a person gets today, use the same
calculation it wraps: `ravi authority parity` (read-only).

## A flag `permissions.source.<area>`

Every area is `legacy` and stays that way until the PR that migrates the area. Do not set one by hand. If one was set
to `source`, remove it with `ravi settings delete permissions.source.<area>` from the operator terminal; the area
returns to the code that decides today.

## `AUTHORITY_UNAVAILABLE`

The local read failed; the message carries the cause. Nothing was decided. Retry; if it repeats, run `ravi doctor`
and read `ravi daemon logs`. It is never safe to treat it as "no permission".
