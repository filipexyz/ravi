# Media agent-first CLI contract / RUNBOOK

## Debug Flow

1. Read the rules: `ravi specs get cli/media --mode rules --json`.
2. Reproduce the failing call with `--json` and read `error.code` first.
3. Exit `1` + `FILE_NOT_FOUND`: the local path is wrong — the file must exist
   on the machine running the CLI, not on the channel side.
4. Exit `1` + `MEDIA_SEND_FAILED`: delivery-side problem (omni CLI missing,
   unmapped instance, Slack upload failure). Isolated remote projection MUST
   still say `Media delivery failed.` with the local suggested action, not
   only `Remote command failed.` The public message is stable and redacted;
   inspect redacted runtime logs and target configuration before retrying.
4a. `MEDIA_SEND_FAILED` with `omni CLI not found. Looked in: ...`: the daemon
   could not find the binary in any place the error lists. The usual cause is a
   daemon that PM2 started from a non-interactive shell: read its PATH with
   `tr '\0' '\n' < /proc/$(pm2 pid ravi)/environ | grep ^PATH=` and compare with
   `command -v omni` in a login shell. Fix it with a link that needs no restart
   (`ln -s "$(command -v omni)" /usr/local/bin/omni`, only when `bun` is also on
   the daemon's PATH: a link on the PATH is run with that PATH, and the
   `#!/usr/bin/env bun` shebang of a global install needs the interpreter) or
   with `OMNI_CLI_PATH` in `~/.ravi/.env` (read at daemon start; the binary's own
   directory then leads the child's PATH, so a bun beside it is found). `omni CLI at <path> could not be
   executed (ENOENT)` is different: the binary exists and its interpreter
   (bun, by the shebang) is not on the PATH.
4b. Exit `1` + `PERMISSION_DENIED` from the remote gateway: the current
   runtime snapshot cannot execute `media send`. Re-run `ravi sessions
   actions --json` and read `unavailableReasonCode`. Explicit `--account` /
   `--to` cannot add the grant. Do not treat this as a transport retry.
5. Exit `1` + `OMNI_AUTH_FAILED`: Omni returned `401` / `Invalid API key`. The
   Omni CLI reads `servers.list.<active>.apiKey` from `~/.omni/config.json`,
   which can be stale relative to the top-level `apiKey` or `OMNI_API_KEY`
   that Ravi's runtime (text send, media download) uses. Copy the live primary
   into the active server entry, or set `OMNI_API_URL` and `OMNI_API_KEY`, then
   retry. `ravi media send --execute` also isolates the child CLI onto a
   config whose `servers.list.default` mirrors `resolveOmniConnection()`.
6. Exit `3`: read `error.plan`, confirm the file name/type, target
   channel/account and target-presence flags, then re-run the same command
   adding `--execute`. The plan intentionally omits the full path, caption and
   personal target IDs.
   If `error.code` is `MEDIA_TARGET_NOT_TURN_CHAT`, there is no plan and
   `--execute` does not help: the turn is held to its own chat. Send without a
   target (it goes to the turn's chat), or ask the operator.
7. If a send executed without `--execute`, the brake regressed: check that
   `contractDryRun` still runs before `sendMediaWithOmniCli` in
   `src/cli/commands/media.ts`.

## Validation

```bash
bun test src/cli/commands/media-json.test.ts src/cli/media-send.test.ts src/cli/media-send-auth.test.ts src/cli/media-send-access.test.ts src/cli/remote-gateway.test.ts src/omni-config.test.ts src/cli/media-send-turn-chat.test.ts src/cli/commands/stickers.test.ts src/permissions/source/media-target-hold.test.ts
```

Live checks (dry-run first — the brake protects you):

```bash
ravi media send /tmp/img.png --json                  # expect exit 3 + plan
ravi media send /tmp/nope.png --json                 # expect exit 1 + FILE_NOT_FOUND
ravi media send /tmp/img.png --caption "oi" --json --execute   # real delivery
```
