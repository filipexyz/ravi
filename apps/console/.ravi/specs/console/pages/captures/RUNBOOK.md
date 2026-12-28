# Ravi Pages Captures Runbook

## Capture a thumbnail

```bash
ravi pages capture <project-ref> --route / --json
```

Use `--site <site-ref>` only for compatibility projects with more than one
stored host. Use `--output thumbnail.jpg` when local image bytes are needed.

## Previews in the Console

Previews appear on their own: after a publish (the host's newest pages) and
when someone who can publish opens the Pages screens. A page whose capture
failed three times for its current version keeps its placeholder until it is
published again; a person can press "Try again" on the page's screen while it
has attempts left. To force one now, run `ravi pages capture` for that route.

## Provider setup

The Pages Worker requires a Cloudflare Browser Run binding named
`RAVI_PAGES_BROWSER` and the existing `RAVI_PAGES_ASSETS` R2 binding.

The Console and Worker MUST share `RAVI_PAGES_CONTROL_TOKEN`. Do not place this
token in CLI requests, capture metadata, URLs, or logs.

## Diagnose

1. Read the capture status and safe failure code from the CLI/API.
2. Confirm the active Page route and source artifact version still match.
3. Check Worker Browser Run usage/limits and Worker logs using the capture id.
4. Check that the generated R2 key uses the capture prefix and that the asset
   record points to that exact key.
5. Retry with a new idempotency key only after understanding a terminal failure.

Capture errors do not change the active release. Do not republish a Page merely
to retry a screenshot.
