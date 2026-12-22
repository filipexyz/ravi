---
id: cli/whatsapp
title: "WhatsApp agent-first CLI contract"
kind: capability
domain: cli
capabilities:
  - whatsapp
tags:
  - cli
  - whatsapp
  - agent-first
  - error-envelope
  - exit-taxonomy
  - write-brake
applies_to:
  - src/cli/commands/group.ts
  - src/cli/commands/whatsapp-dm.ts
  - src/cli/whatsapp-account.ts
  - src/omni/mentions.ts
  - src/omni/client.ts
  - src/cli/agent-contract.ts
  - src/cli/registry.ts
  - src/cli/commands/whatsapp-pair.ts
  - src/channels/whatsapp/link-from-turn.ts
  - src/channels/whatsapp/link-from-turn-authority.ts
  - src/channels/slack/private-notice.ts
  - src/plugins/internal/ravi-system/skills/whatsapp/SKILL.md
owners:
  - ravi-dev
status: active
normative: true
---
## Intent

Make `ravi whatsapp group` and `ravi whatsapp dm` reliable for agent consumers
under the agent-first contract defined by `cli`: typed error envelopes, the
0/1/2/3 exit taxonomy, proportional confirmation, and compact
discovery. This is the highest external-risk CLI domain: its mutations act on
REAL WhatsApp groups and people — a wrong send, remove or leave is socially
irreversible. Confirmation follows the actual effect; demoting an admin is an
immediate authority reduction.

## Invariants

1. **Risky external mutations do not execute without `--execute`.** Every
   braked op that changes live WhatsApp state MUST default to dry-run (exit 3,
   `dryRun: true`, `plan`)
   and MUST emit the dry-run BEFORE any provider/NATS/queue call — including
   read-only provider calls made on the send path (group-metadata resolution).
   Plans MUST replace phone/JID targets and text with bounded metadata:
   `group send` uses `{channel, accountId, instanceId, targetType, targetRef, effect,
   messageChars, mentionTargetCount}`; `group create` uses `{subjectChars,
   accountId, participantCount, requestedAdminCount, actorAdminCount, agentId,
   createAgent}`; add/remove/promote use `{targetType, targetRef,
   participantCount, accountId}`; revoke/leave/settings use `{targetType,
   targetRef, effect, accountId}`
   (settings also has `setting`); join uses `{inviteProvided, accountId}`;
   rename adds `subjectChars`; description adds `descriptionChars`. DM plans use
    `{channel, accountId, targetType, targetRef, effect}` plus only `messageChars`
    or `receiptCount` as applicable. `targetType` is `group` or
   `contact`; `targetRef` is a stable SHA-256 prefix used only to distinguish
   targets. No target suffix, display name, phone, JID, subject, invite,
   message id, or message text may appear.
2. With `--json`, every failure on a migrated op MUST return the envelope
   `{success:false, op, error:{code, message, retryable, suggestedAction, suggestions?|acceptedFlags?}}`.
3. Exit codes MUST follow the taxonomy: `0` success · `1` error (not-found /
   provider) · `2` usage error · `3` blocked by policy (write brake).
4. `whatsapp group info` on an unknown group MUST exit 1 with `GROUP_NOT_FOUND`
   and up to 3 `suggestions` built ONLY from the group list already fetched
   during resolution (omni REST, or the local chat model fallback) — never from
   an extra live call made just for suggestions.
5. Participant validation (`group create`, `group add`) and DM target
   resolution (`dm send|read|ack`) MUST fail unknown targets with
   `CONTACT_NOT_FOUND` (exit 1) and suggestions from the LOCAL contacts DB.
6. Validation and local resolution MUST run BEFORE the brake: an invalid
   setting, unknown contact, or unknown routed agent fails with its own error
   even in dry-run — the dry-run plan never promises an impossible write.
7. `whatsapp group list` and `whatsapp dm read` MUST accept `--fields a,b,c`
   for compact output.
8. When invoked from an agent context (`RAVI_*` envs present), a thrown
   `ContractError` MUST preserve its exit code through the registry dispatcher —
   the brake exits 3, never a generic `Error: ...` with exit 1.
9. `dm read` is always a pure local-history read: it never emits a receipt and
   never accepts `--execute`. The legacy `--no-ack` flag remains accepted as a
   deprecated no-op during migration. `dm ack` is the explicit external receipt
   operation and always requires `--execute`.
10. `group demote` MUST execute immediately because it reduces authority. It
    remains a `mutate` operation and MUST call the provider exactly once.
11. `whatsapp group create --agent` (including `--create-agent`) MUST publish
    the introduction as an immediate interactive-lane `session.bootstrap`
    (`_interactiveStart: true`). It MUST NOT set `_deferRuntimeStart`.
    Success text and JSON `Inform: sent` mean the greeting was dispatched
    for a real turn. The agent MUST NOT stay mute until the first group
    message.

12. The WhatsApp account of `group` and `dm` commands MUST be chosen by channel, never by the
    account name of the turn alone: `--account` wins (and one naming a non-WhatsApp account MUST be
    refused, listing the WhatsApp accounts); a turn whose channel is WhatsApp uses its own account;
    otherwise the single enabled WhatsApp account is used; with several WhatsApp accounts a turn from
    another channel MUST fail naming them (`Pass --account <id>`) instead of guessing, and so MUST a
    command with no turn at all (terminal, cron, script): instances are listed by name, so "the first
    account" is whichever sorts first, which can be one nobody uses or one that is disconnected, and a
    send through the wrong account reaches real people. Channel names MUST be compared through `canonicalChannelId`: instances are stored as
    `whatsapp` while the Omni consumer publishes turns as `whatsapp-baileys`. "No omni instance mapped"
    errors MUST list the WhatsApp accounts. Each refusal MUST reach the command envelope with its own
    code (`AMBIGUOUS_WHATSAPP_ACCOUNT`, `ACCOUNT_NOT_WHATSAPP`, `NO_WHATSAPP_ACCOUNT`), exit 1 and a
    `--account <id>` advice, not as a generic `COMMAND_FAILED`.
13. `group send here|current|.` means the chat of the current turn and MUST only resolve in a WhatsApp
    turn. From any other channel it MUST fail before the plan with a message asking for a group ID or
    JID, never plan a send to a non-WhatsApp chat id.
14. `group info` MUST take its participants from the live member list WhatsApp reports
    (`participantsSource: "omni.group-members"`); Omni's chat model only adds display names. The JID
    used for that request MUST be the one of the group that matched, also when the caller passed the
    subject. When the live list fails or is empty it MAY fall back to the people Omni has seen
    (`participantsSource: "omni.chat-model"`), MUST set `participantsComplete: false` (equal counts do
    not prove the same members) and MUST explain why in `participantsNote`.
15. An explicit `--mention` target whose placeholder is already written in the message text MUST NOT be
    prefixed again, and one person MUST produce exactly one mention entry, whether the id came from the
    text (`<phone>@s.whatsapp.net`) or from `--mention` (bare digits). The same holds for one member
    written as `@lid` and as a phone (text and `--mention`, or two `--mention` targets) whenever the group
    metadata links the two forms (`platformUserId` plus a phone alias, which may be stored with
    formatting); a `<phone>@s.whatsapp.net` reference MUST also match a member carried as a bare number,
    and that member MUST be mentioned by the native id. When the member is a bare number and nothing
    proves its suffix (no distinct phone alias), the JID the caller supplied (`<lid>@lid` from the live
    roster) MUST be kept instead of a guessed `@s.whatsapp.net`. Without metadata that links the forms nothing can
    tell they are one person and two mentions go out; the skill tells the agent to use one form.
16. A command that fails by throwing a `ContractError` it never rendered (the `whatsapp pair` flow, a channel
    control refusal) MUST still print it: the registry renders every `ContractError` that
    `wasContractErrorRendered` does not know, so no failure exits 1 with empty output.
17. `whatsapp link <account> --phone <digits>` is the turn entry of pairing and MUST: refuse every caller but the
    operator as the verified sender of the turn (`LINK_NOT_OPERATOR`, before anything reaches the runner); refuse
    without `--phone` or with anything but digits; refuse a chat whose channel has no private notice
    (`PRIVATE_NOTICE_UNAVAILABLE`, nothing opened); deliver the pairing code only in a private notice to that person,
    sent from the daemon process (never through `ravi.outbound.deliver`, which the replay stream keeps); keep the code
    out of the command result, the session Inform, logs and control arguments; cancel the window when the notice cannot
    be delivered; scrub copies the platform keeps when the window closes; and report the outcome to the session that
    asked with a stable lower-snake reason. The QR stays terminal-only (`whatsapp pair`).
18. `whatsapp link` MUST keep one watcher per account in the daemon: a second `link` while a window is watched joins it
    (the runner is not asked again, the code goes out once, the session hears one outcome); a window the terminal opened
    in QR mode MUST be refused (`PAIRING_WINDOW_BUSY`) without sending anything.
19. `whatsapp pair` MUST be refused in every agent turn by the Bash hook (`terminal_only`, superadmin included, any
    path or wrapper such as `script -q /dev/null` or `bash -c`), pointing to `whatsapp link`. Its own process checks (no
    runtime context, an interactive terminal: `TERMINAL_REQUIRED`) are heuristics an agent can defeat on its shell, not
    the authority.

## Write classification (brake decision per op)

| op | class | brake |
|---|---|---|
| group send | message reaches real humans (high) | dry-run + `--execute` |
| group create | group creation notifies participants; also creates local chat/route/session (high) | dry-run + `--execute` |
| group add | adds real people, visible to the group (high) | dry-run + `--execute` |
| group remove | removes real people, socially irreversible (destructive) | dry-run + `--execute` |
| group promote | grants real admin power (high) | dry-run + `--execute` |
| group demote | strips admin power (authority reduction) | immediate |
| group revoke-invite | kills links already shared (destructive) | dry-run + `--execute` |
| group rename / description / settings | changes what every member sees / who can post (high) | dry-run + `--execute` |
| group join / leave | membership changes visible to all members (high) | dry-run + `--execute` |
| dm send | message reaches a real person (high) | dry-run + `--execute` |
| group list / info / invite | reads | not braked (declared) |
| dm read | local history read; legacy `--no-ack` is a no-op | not braked |
| dm ack | external read-receipt emission | dry-run + `--execute` |

`join`, `leave`, `description` and `settings` are authorized as `mutate`
because they can produce external effects. Exact legacy read grants follow the
[global compatibility
migration](../SPEC.md#authorization-and-confirmation-are-different-controls).

## Official error cases

| case | code | exit |
|---|---|---|
| group not found (info resolution) | `GROUP_NOT_FOUND` + suggestions from the already-fetched list | 1 |
| unknown participant / unresolvable DM target | `CONTACT_NOT_FOUND` + local-DB suggestions | 1 |
| braked write without `--execute` | `WRITE_REQUIRES_EXECUTE` + plan | 3 |
| invalid flag/arg (parser level) | `USAGE_ERROR` + acceptedFlags | 2 |

## Internal consumers

`src/plugins/internal/ravi-system/skills/whatsapp/SKILL.md` teaches this surface
and MUST document `--execute` on every braked op and list the unbraked ops
explicitly. Other teaching surfaces updated with `--execute`: the `agents` and
`architect` skills, `src/prompt-builder.ts` (group-create suggestion + sentinel
DM instructions), `docs/guides/routing.mdx` and `docs/cli/overview.mdx`.
The sentinel prompt teaches `dm read` for local inspection and `dm ack ...
--execute` for an intentional external receipt.
Daemon-side outbound delivery publishes to NATS directly (channel senders), not
through this CLI, so the brake does not affect runtime message routing.

## Validation

- `bun test src/cli/commands/group.test.ts src/cli/commands/channels-json.test.ts`
  covers group writes, pure DM reads with zero NATS emits, explicit receipt
  confirmation, and compact reads.
- `bun tsc --noEmit` clean.
- Live checks (isolated `RAVI_STATE_DIR`, daemon running): `whatsapp group send
  <jid> "test" --json` → exit 3 and NO message delivered; adding `--execute`
  delivers; `whatsapp group info nope --json` → `GROUP_NOT_FOUND` exit 1.

## Known Failure Modes

- Parser-level usage errors use the global exit-2 `USAGE_ERROR` envelope with
  `acceptedFlags`.
- `group send` resolves group metadata via a provider call BEFORE sending when
  mentions are used; if the brake were placed after that resolution, dry-run
  would still hit the live bridge. The brake sits before ANY provider call.
- `group create` performs local side effects (agent creation via
  `--create-agent`, chat/route/session registration) after the WhatsApp call;
  the brake must stay ahead of `ensureGroupAgent`, or dry-run would create
  agents and directories.
- `validateParticipantsAreContacts` and `resolveWhatsAppJid` fail BEFORE the
  brake by design (invariant 6); moving them after would let a dry-run lie
  about an impossible write.
