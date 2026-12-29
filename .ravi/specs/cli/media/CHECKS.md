# Media agent-first CLI contract / CHECKS

## Checks

- `media send <file> --json` without `--execute` MUST exit 3, MUST report
  `dryRun: true` with a minimal plan carrying `fileName`, `mimeType`,
  `mediaType`, `captionPresent`, `voiceNote` and target channel/account plus
  chat/thread presence flags. It MUST NOT expose the resolved path, caption or
  personal target IDs, and MUST NOT call the omni CLI or the Slack native
  sender.
- `media send <file> --json --execute` MUST perform the delivery and return the
  typed success payload.
- `media send /path/that/does/not/exist --json` MUST exit 1 with the
  `FILE_NOT_FOUND` envelope BEFORE any brake output.
- A delivery failure after `--execute` MUST exit 1 with `MEDIA_SEND_FAILED` and
  `retryable: true` in the envelope, except Omni `401` / `Invalid API key`
  which MUST exit 1 with `OMNI_AUTH_FAILED`, `retryable: false`, and a
  `suggestedAction` that names the `servers.list.<active>.apiKey` vs
  top-level / `OMNI_API_KEY` divergence without echoing the key.
- Isolated remote `media send` failures with `MEDIA_SEND_FAILED`,
  `OMNI_AUTH_FAILED`, or `FILE_NOT_FOUND` MUST keep the code and replace the
  remote message / `suggestedAction` with the local catalog copy. Generic
  `COMMAND_FAILED` MUST stay `Remote command failed.` The normalized original
  cause and typed provider/status/code context MUST remain readable. Embedded
  credentials and raw provider payloads MUST be absent. The same catalog code
  on another `op` MUST NOT receive media copy.
- A nested Omni delivery error MUST preserve its provider code, status and
  failure reason in the normalized diagnostic, without an embedded instance
  token. A 422 gateway wrapper MUST NOT replace that diagnostic.
- `media send --execute` MUST authenticate the spawned Omni CLI with the same
  `apiUrl`/`apiKey` `resolveOmniConnection()` would give the Ravi Omni client,
  including writing that key into `servers.list.default` via `OMNI_CONFIG_DIR`
  so a stale server entry cannot win.
- `media send --execute` MUST run an `omni` that is not on the PATH when
  `OMNI_CLI_PATH` or the global bun bin holds it, with that binary's directory
  first on the child's PATH (`src/cli/omni-executable.test.ts`, and the two
  `sendMediaWithOmniCli` cases in `src/cli/media-send.test.ts`). Reverting the
  spawn to a bare `omni` with the PATH untouched MUST fail them.
- The sessions builder `buildCurrentSessionMediaSendCommand` MUST render
  `ravi media send "<file-path>" --execute`.
- The `sendCommand` field returned by `image generate` and `audio generate`
  MUST include `--execute`.
- `bun test src/cli/commands/media-json.test.ts src/cli/media-send.test.ts src/cli/media-send-auth.test.ts src/cli/media-send-access.test.ts src/cli/omni-executable.test.ts src/cli/remote-gateway.test.ts src/omni-config.test.ts src/cli/media-send-turn-chat.test.ts src/cli/commands/stickers.test.ts src/permissions/source/media-target-hold.test.ts`
  SHOULD pass after any change to the media contract, Omni CLI auth wiring,
  isolated remote projection, or the turn-chat rule.
- The turn-chat rule (SPEC invariant 9). Each row says what is contract, what
  a test observed in the simulated transport, and what a test exercised
  through the command. A blank cell means no test covers that column.

  | Case | Contract | Observed in the simulated transport (`src/cli/media-send-turn-chat.test.ts`) | Exercised through the command |
  |---|---|---|---|
  | contact's turn, target in another chat | refused, `MEDIA_TARGET_NOT_TURN_CHAT`, exit 3, `field: "to"` | `sendMediaWithOmniCli` throws, zero calls to the simulated Slack sender | `media send` (`src/cli/daemon-file-read-access.test.ts`) and `stickers send` (`src/cli/commands/stickers.test.ts`) throw this code, not `WRITE_REQUIRES_EXECUTE`, with no plan; the sticker has a dry-run case (no `--execute`) that prints nothing and emits nothing, and an execution case with a simulated send that emits nothing |
  | contact's turn, no target | sent to the turn's own chat | one call to the simulated sender with the turn's account, chat and thread | |
  | contact's turn, `--to` equal to the turn's chat | sent | one call to the simulated sender | `media send` reaches the ordinary dry-run (`daemon-file-read-access.test.ts`) |
  | contact's turn, another account, channel or thread id | refused, `field` names it | zero calls | |
  | command source differs from the chat recorded on the turn | refused | `assertMediaTargetIsTurnChat` throws | |
  | turn recorded no chat of its own | refused, `field: "source"` | `assertMediaTargetIsTurnChat` throws | |
  | sticker in a turn recorded in a thread, no target (the event carries no thread) | refused, `field: "thread"` | | `stickers send` in a dry-run (no `--execute`): this code, no plan printed, nothing emitted; and on execution with a simulated send: nothing emitted |
  | sticker to another chat | refused before the route is read | `sendStickerThroughNativeChannel` throws, route read zero times | |
  | `stickers send` with a source and `--session` | `--session` not read; the turn's chat is compared | | reaches the ordinary dry-run |
  | owner's turn, agent's own turn, operator with no runtime turn | previous target and delivery rules kept | one call to the simulated sender with the other chat | |
  | remote projection of the refusal | fixed Portuguese message and action, not the generic policy line | | |

  Note on the remote projection: `src/cli/remote-gateway.test.ts` is a unit
  test of the projection alone. It builds the gateway's JSON error itself and
  calls `remoteGatewayErrorToContractError` with the operation names `media
  send`, `stickers send` and `image generate` as parameters; no command runs
  in it.

  Mutants (removing each call to `assertMediaTargetIsTurnChat`) are declared,
  not yet run; no row above claims a mutant was killed.
