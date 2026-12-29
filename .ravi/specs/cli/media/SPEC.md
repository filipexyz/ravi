---
id: cli/media
title: "Media agent-first CLI contract"
kind: capability
domain: cli
capabilities:
  - media
tags:
  - cli
  - media
  - agent-first
  - error-envelope
  - exit-taxonomy
  - write-brake
applies_to:
  - src/cli/commands/media.ts
  - src/cli/media-send.ts
  - src/cli/omni-executable.ts
  - src/cli/media-send-auth.ts
  - src/cli/media-send-access.ts
  - src/cli/remote-gateway.ts
  - src/omni-config.ts
  - src/cli/commands/sessions.ts
  - src/cli/agent-contract.ts
owners:
  - ravi-dev
status: active
normative: true
---
# Media agent-first CLI contract

## Intent

Make `ravi media` reliable for agent consumers under the agent-first contract
defined by `cli`: typed error envelopes, the 0/1/2/3 exit taxonomy and a
write brake on `media send` — the op that delivers a file to a REAL chat on a
live channel (WhatsApp/Slack) and cannot be unsent.

## Invariants

1. With `--json`, every failure on `media send` MUST return the envelope
   `{success:false, op, error:{code, message, retryable, suggestedAction, ...}}`.
2. Exit codes MUST follow the taxonomy: `0` success · `1` error (not-found /
   delivery) · `2` usage error · `3` blocked by policy (write brake).
3. `media send` MUST default to dry-run and require `--execute`; the dry-run
   MUST report `dryRun: true` and a semantically minimal `plan` with
   `fileName`, `mimeType`, `mediaType`, `captionPresent`, `voiceNote` and a
   target containing only `channel`, `accountId`, `chatIdPresent` and
   `threadIdPresent`. The plan MUST NOT contain the resolved path, caption,
   chat ID or thread ID, and MUST NOT call the omni CLI or the Slack native
   sender.
4. A missing local file MUST exit 1 with `FILE_NOT_FOUND` BEFORE the brake — no
   plan is shown for a send that could never happen.
5. Delivery failures after `--execute` MUST exit 1 with `MEDIA_SEND_FAILED`
   (`retryable: true`), except Omni `401` / `Invalid API key` which MUST exit 1
   with `OMNI_AUTH_FAILED` (`retryable: false`) and a `suggestedAction` that
   names the `servers.list.<active>.apiKey` vs top-level `apiKey` /
   `OMNI_API_KEY` divergence without echoing the key or raw provider payload.
   Isolated remote projection MUST keep those catalog codes and replace the
   remote message / `suggestedAction` with the local catalog copy. Generic
   codes such as `COMMAND_FAILED` stay `Remote command failed.` The projection
   MUST retain the normalized provider cause and typed diagnostic context
   (`operation`, `provider`, `status`, `code`) alongside the catalog headline.
   Secret values and raw provider payloads MUST NOT traverse the envelope;
   redaction uses the shared diagnostic contract. `FILE_NOT_FOUND`
   on `media send` uses the same local catalog copy; the same code on another
   `op` MUST NOT receive media copy.
6. `media send --execute` MUST authenticate the spawned Omni CLI with the same
   `apiUrl`/`apiKey` `resolveOmniConnection()` gives the Ravi Omni
   client/runtime. Because the Omni CLI prefers `servers.list.<active>.apiKey`
   over the flat / env key, the child process MUST receive an isolated
   `OMNI_CONFIG_DIR` whose `servers.list.default` mirrors that resolved
   connection (plus `OMNI_API_URL` / `OMNI_API_KEY`).
7. When invoked from an agent context (`RAVI_*` envs present), a thrown
   `ContractError` MUST preserve its exit code through the registry dispatcher.
8. `media send --execute` MUST locate the Omni CLI without relying on the PATH
   alone, because a daemon that PM2 started from a non-interactive shell (an SSH
   command, a detached update) has no `~/.bun/bin` on its PATH while the same
   `omni` works from a login shell. The order is `OMNI_CLI_PATH` (an absolute
   path), then the PATH, then the places a global bun install keeps binaries:
   `$BUN_INSTALL/bin`, `~/.bun/bin` and the directory of the running runtime.
   A binary found outside the PATH MUST run with its own directory first on the
   child's PATH, so a `#!/usr/bin/env bun` shebang finds the interpreter beside
   it. When no binary is found the error MUST list every place searched; it MUST
   NOT say only "not found in PATH". An ENOENT after the binary was found MUST
   name the path and point at the interpreter, not claim the CLI is missing.
9. In a turn a contact is behind, media MUST go only to that turn's own chat.
   Who is held is decided in one place, from the runtime's marks on the turn's
   context and never from text: `mediaTargetLockedToTurnChat`
   (`src/permissions/source/media-target-hold.ts`). A turn confined to the
   session workspace, or one whose `actorPrincipal` or `relayCallerContactId`
   names a contact other than the owner acting with `ownerAuthority`, is held.
   `assertMediaTargetIsTurnChat` (`src/cli/media-send-turn-chat.ts`) compares
   the target the sender resolved (explicit `--channel`, `--account`, `--to`,
   `--thread-id` over the command's source) with the chat recorded on the
   turn's context (the channel by its canonical id, so `whatsapp-baileys` and
   `whatsapp` are the same). In a held turn, a target whose channel, account,
   chat or thread differs from that chat (or any send, with or without a
   target, when the turn recorded no chat of its own) MUST be refused with `MEDIA_TARGET_NOT_TURN_CHAT`, exit 3, and
   the refusal's `field` (`channel`, `account`, `to`, `thread`, `source`).
   The check sits before routing, staging for transport and sending the file:
   `sendMediaWithOmniCli` (used by `media send`, `image ... --send` and
   `audio ... --send`) and `sendStickerThroughNativeChannel` call it first;
   the `media send` and `stickers send` commands also call it before their
   dry-run. Producing the file (an image or audio generation, an atlas split)
   happens before and is not covered. `stickers send` resolves its target
   first: an explicit target, else the command's own source, else `--session`;
   with a source present `--session` is not read, and the resolved target is
   what is compared, thread included: the sticker event carries only the
   resolved target's thread, so a target without one compares as no thread. The words are fixed local copy
   (`src/cli/media-target-copy.ts`), in Portuguese, and echo no identifier,
   file name or caption; the remote gateway projects the same message and
   action for this code instead of the generic policy line, and for `source`
   the action says to start the request in the chat where the media must
   arrive or ask the operator. The operator's own turn and a turn no person is
   behind keep the previous target and delivery rules, subject to each channel.
   Target spellings other than an exact chat id (an alias, a contact name, an
   empty value, a different case or padding) are not exercised by the tests.
   The account compares literally: an account name the channel would resolve
   case-insensitively (`RAVI-SLACK` for `ravi-slack`) is refused, not sent.

## Write classification (brake decision per op)

| op | class | brake |
|---|---|---|
| send | external delivery to a live chat (high) | dry-run + `--execute` |

## Official error cases

| case | code | exit |
|---|---|---|
| local file missing | `FILE_NOT_FOUND` | 1 |
| delivery failure | `MEDIA_SEND_FAILED` (retryable) | 1 |
| Omni 401 / invalid API key | `OMNI_AUTH_FAILED` (not retryable) + config-divergence suggestedAction | 1 |
| braked send without `--execute` | `WRITE_REQUIRES_EXECUTE` + plan | 3 |
| a contact's turn names a target that is not its own chat | `MEDIA_TARGET_NOT_TURN_CHAT` (not retryable) | 3 |

## Internal consumers

- `src/cli/commands/sessions.ts` (`buildCurrentSessionMediaSendCommand` and the
  `sendMedia` usage hint) teaches `ravi media send "<file-path>" --execute` to
  live agents; the builder MUST carry `--execute`. `sessions actions` MUST
  advertise `media.send` as available only when the current runtime snapshot
  allows `media send` (or when no snapshot is present, in which case channel
  capability remains). Explicit `--account` / `--to` do not grant authority.
- `ravi image generate` and `ravi audio generate` return a `sendCommand` field
  that MUST carry `--execute` (`ravi media send "<path>" --execute`).

## Known gaps

- SKILL GAP: there is no `media` skill under
  `src/plugins/internal/ravi-system/skills/`; the surface is taught only through
  the sessions action hints and the image/audio skills. A dedicated skill (or a
  section in a channel skill) is pending.
- Parser-level usage errors use the global exit-2 `USAGE_ERROR` envelope because
  `media` is registered in `AGENT_CONTRACT_DOMAINS` (`src/cli/agent-contract-domains.ts`).

## Validation

- `bun test src/cli/commands/media-json.test.ts` green (the `media send
  contract` block included, including `OMNI_AUTH_FAILED`).
- `bun test src/cli/media-send.test.ts src/cli/media-send-auth.test.ts src/cli/media-send-access.test.ts src/cli/remote-gateway.test.ts src/omni-config.test.ts`
  green (credential wiring + 401 classification + isolated catalog projection).
- Live checks: `ravi media send /tmp/img.png --json` → exit 3 + plan; adding
  `--execute` delivers; `ravi media send /tmp/nope.png --json` →
  `FILE_NOT_FOUND`, exit 1.

## Known Failure Modes

- `sendMediaWithOmniCli` both validates the file and resolves the target; the
  brake must run BEFORE it, so the command re-implements the cheap local checks
  (existsSync + mime inference) and shows the context-resolved target in the
  plan without calling the resolver that can spawn `omni`.
- Consumers that teach `ravi media send` without `--execute` put live agents in
  an exit-3 loop; the sessions builders and the image/audio `sendCommand`
  strings are the canonical teaching surfaces and carry the flag.
