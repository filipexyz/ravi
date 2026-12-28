---
id: permissions/profiles/checks
title: "Permission Profile Checks"
kind: checks
domain: permissions
capability: profiles
---

# Permission Profile Checks

## Regression Tests

- `bun test --preload ./src/test/isolated-runtime-preload.ts src/cli/commands/permissions.test.ts`
  covers all four built-ins before tag creation: dry-run without writes,
  allow/deny expansion parity with the executor materializers, apply of eligible
  profiles to a human in a Slack chat, read-back with `permissions list --chat`, empty grants,
  idempotent replay and revoke. A second contact stays at zero authority.
- Unknown profiles MUST name the available profiles and concrete inspection
  commands. A `full-access` preview MUST include the expanded ceiling and the
  explicit operator-approval requirement. `allow`/`resolve --profile full-access
  --apply` MUST fail with `FULL_ACCESS_APPROVAL_REQUIRED` before any profile,
  contact grant or agent-ceiling write while verified approval consumption is
  unavailable. The dry-run MUST NOT suggest that blocked apply command.
- `bun test src/cli/commands/permissions-request.test.ts` covers, through the
  command, who may still decide: with two owners, an open request is reused
  only while a delivered prompt is with someone who can decide it now (an
  offered owner whose delivery failed does not keep it pending; the stale one
  is closed and a new prompt goes to the owner who can decide); a request still
  being delivered is returned with no delivery reported; an owner's own access
  is asked of nobody, not the other owner, in the plan and on execute, and a
  request opened before its grantee became an owner is refused to the other
  owner; each refusal says its cause and next step (no owner: `ravi owner
  claim`; unreachable owner: link a direct chat; failed delivery: the
  transport's cause).
- `bun test src/permissions/grant-requests/` covers the core with fake adapters
  on two channels: a request is offered to the installation owner on every
  reachable channel and to nobody else (not another admin, not the grantee, not
  an ordinary contact); with only another admin reachable, or the owner as the
  grantee, it fails closed and asks nobody; it works from any
  turn channel and reuses an identical open request; no adapter, no eligible
  grantor or a failed delivery fails closed with nothing pending; the owner's
  answer applies the grant for the target chat only and writes no agent
  permission; asked on one channel and answered on another works; a non-admin, an
  unknown sender, the grantee, an agent that holds admin (even with an id equal to
  an offered admin's contact id) and an admin who was not offered the request are
  ignored; an answer counts only through the prompt delivered to that same person
  (`deliveredTo`, required, on both channels); an expired or decided request is told only to a verified, offered approver; the early `ravi.inbound.reply` goes only for a quote-reply of a recorded grant prompt from a sender that is neither the bot's echo nor an agent; the answer is the verified sender, never text; a request cannot be
  decided twice (the claim is single-use even when both read it as pending) or
  after it expired; the sweep expires it; and the core directory has no channel
  import (static, multiline, side-effect or dynamic `import(`) or channel-name
  literal. A contact whose turns in that chat already hold full access (admin
  tag in a chat with no grants, or a governed chat whose overlay covers it) is
  refused with `already_held` before any adapter is asked, also over an open
  identical request, which is closed and can no longer be approved; a governed
  chat whose overlay does not cover it still asks.
- `bun test src/channels/slack/grant-request-adapter.test.ts` covers the Slack
  adapter: it reaches only human Slack identities on enabled instances, sends a
  private card naming contact and chat with ids and offering one intent, turns an
  admin click into a core approval (card replaced), answers a non-admin click
  without granting, handles Ignore, later clicks and expiry, leaves legacy and
  foreign ids alone, and the legacy click feedback runner never answers a grant
  request; a card too long for one section is delivered in sections of at most
  3,000 characters, with nothing dropped.
- `bun test src/channels/whatsapp/grant-request-adapter.test.ts` covers the WhatsApp
  adapter: it reaches only contacts with a DM on an enabled WhatsApp instance (not
  groups, not a disabled instance, not someone who never wrote), at their most
  recent DM; the message names contact and chat with ids and the expiry; an
  approver's `aprovo`/`nego` applies or rejects through the core and is confirmed;
  only a whole word counts; a non-admin or unknown sender is ignored and told
  nothing, whatever the words claim; expired and already-decided answers are
  reported to the approver; a reply to any other message is left alone; a long
  request is still one message.
- `bun test src/omni/consumer-context.test.ts -t "quote-reply announcement"`: a
  quote-reply is announced with the raw sender jid, instance and account, also for
  a DM with no route or a sentinel DM, and a message that quotes nothing announces
  nothing.
- `bun test src/channels/grant-request-cross-channel.test.ts` covers both real
  adapters together: asked from a Slack turn and answered by the owner on WhatsApp
  while another admin gets nothing, asked from a WhatsApp turn and answered by the
  owner on Slack while another admin is refused, and a non-admin or a late answer
  refused on both.
- `bun test src/approval/grantor.test.ts` covers the channel-free gate: it asks the
  resolver registered for the channel and uses the generic lookup for the rest.
- `bun test src/cli/commands/permissions-request.test.ts` covers the command: it
  returns `pending` at once from a Slack, WhatsApp or terminal turn, only plans
  without `--execute`, fails closed with the three codes, refuses a contact that
  already holds full access in that chat (`FULL_ACCESS_ALREADY_HELD`, exit 3,
  nobody asked, also in the plan; its advice names the held relay and the
  governed-chat automation refusal, which no grant lifts, and that a cron job
  bound to that chat is allowed; its message says an open identical request was
  closed only when a real request closed one, never in the plan), accepts only full-access
  / one contact / one chat / an executor that already holds admin, reads the
  request back with `request-status` (`applied` only when the grant is in place)
  and the printed revoke command removes it.
- `bun test src/cli/remote-gateway.test.ts -t "full access approved"`: a remote
  `permissions allow|resolve` blocked with `FULL_ACCESS_APPROVAL_REQUIRED` names
  `permissions request full-access` and does not forward server text.
- More than 500 stored profiles, including older rows behind newer non-profile
  tags, MUST all appear in `acceptedValues`; the inline diagnostic stays bounded.

- Materialize an agent with `agent.defaults.runtimePermissions.profile =
  "full-access"` and assert `admin system:*`, `execute executable:*`,
  `use tool:*`, and `use skill:*` appear with `agent-default-capabilities`
  provenance.
- Persist `chat-only` as `{ profile: "chat-only" }` (never `null`). Materialize
  of that agent and its `agent_identity` MUST have no `use:tool:*` and no
  bootstrap execute groups/executables. `permissions <id> none` MUST still
  restore the bootstrap floor.
- CLI/help for `agents permissions` MUST list `chat-only` beside
  bootstrap/full-access and MUST describe `none`/`clear`/`off` as reset to
  bootstrap minimum, not zero-authority.
- Materialize an agent with explicit runtime capabilities and assert only those
  capabilities are added beyond bootstrap.
- Materialize a contact tagged `permission.admin` and assert admin authority
  appears only through `contact-policy-permissions`.
- `permissions allow <profile> --to contact:<id>` without `--chat`,
  `--chat-tag`, or `--force` MUST fail with `CHAT_SCOPE_REQUIRED`; with
  `--chat` it MUST store a chat-scoped grant and MUST NOT attach a global
  contact tag.
- Add a generic CRM tag and assert it does not materialize runtime authority.
- Build delegated authority with agent, actor, surface, and turn capabilities;
  assert intersection, surface inheritance, explicit deny, constraints, and
  overrides match `src/permissions/delegation.test.ts`.
- Create an agent under a runtime creator and assert creator visibility is
  persisted as `view agent:<created-id>` in provider-owned config.
- Initialize the DB with existing agents and assert the default agent
  materializes `view agent:*`.
- CLI/help output for `agents create`, `agents permissions`, command-access
  denials, and permission approval prompts MUST present profile/tag or
  least-privilege inspection as the normal next step and label `full-access` as
  break-glass.
- `permissions check --json` for a denied capability MUST include the shared
  guidance envelope with `canonicalCapability`, `inspectCommands`,
  `preferredPath`, `rawCapabilityFallback`, `breakGlass`, `requestShape`, and
  `nextSteps`.
- When a provider-owned system tag from source `permissions` contains the
  missing capability, `permissions check` and command-access denial guidance
  MUST name that tag in `preferredPath.suggestedTags`.
- A runtime refusal for a missing capability MUST name the capability and
  point recurring access to provider-owned profile/tag policy; no approval
  prompt is sent.
- The installed `ravi-system-permissions-manager` skill MUST teach agents to
  materialize/check first, ask for provider-owned profiles/tags for recurring
  access, and avoid `full-access` except break-glass.

## Commands

```bash
bun test src/permissions/provider-runtime.test.ts
bun test src/permissions/chat-only-parity.test.ts
bun test src/permissions/delegation.test.ts
bun test src/cli/commands/agents.test.ts
bun test src/cli/commands/permissions.test.ts src/cli/command-access.test.ts src/approval/service.test.ts
```

## Shared definition reductions

- `bun test --preload ./src/test/isolated-runtime-preload.ts src/router/router-db.contexts.test.ts`
  MUST preserve context provenance, capabilities and lifecycle timestamps when
  recording authority withdrawal. Metadata and descendant revocations MUST
  commit or roll back together inside the caller's transaction; unrelated
  contexts and existing lineage MUST remain intact.
- `bun test --preload ./src/test/isolated-runtime-preload.ts src/cli/commands/permissions.test.ts`
  MUST cover a legacy chat-only definition shared by multiple contacts and chat,
  chat-tag and global grants: dry-run leaves snapshots live, apply revokes all
  affected roots, descendants and actor projections, and another profile stays
  live. A rejected context write MUST roll back the profile and all revocations.
- `bun test --preload ./src/test/isolated-runtime-preload.ts src/permissions/apply-grant.test.ts src/runtime/context-registry.test.ts`
  MUST retain direct profile-source snapshot revocation and prove label-only and
  additive updates leave existing contexts live.
  Regressions MUST cover live issued children behind revoked roots/projections
  and unrelated colon-bearing profile names that share the target's suffix.
- `bun test --preload ./src/test/isolated-runtime-preload.ts src/runtime/runtime-request-context.test.ts`
  MUST revoke issued and chained relays after a shared profile reduction and
  prevent queued relays from historical callers restoring the old authority.
  Ordinary turn rotation MUST still allow queued relays to preserve their
  original narrowing, and contact attribution MUST survive authority withdrawal.
- `permissions request full-access --to agent:<id>` MUST ask only the owner (`permission-owner`), MUST refuse another admin's answer as `not_grantor`, MUST raise the agent to full-access only on the owner's approval, single use, and MUST apply nothing (`failed`) when the agent's profile changed after the request (`permissions-request.test.ts`, "the owner approves widening an agent").
- A contact request whose executor lacks admin MUST ask only the owner and, on approval, MUST write both the contact grant and `admin:system:*` on the executor's ceiling; a chat-only executor MUST still fail with `FULL_ACCESS_EXECUTOR_CEILING`.
- A request for a target the owner rejected less than 30 minutes ago MUST fail with `FULL_ACCESS_REQUEST_RECENTLY_REJECTED` and ask nobody; another target MUST still be asked. A blocked owner MUST NOT be offered a request. `request-status` of a plan that raised the executor MUST say `applied: false` once the executor's ceiling no longer holds admin. Running the revert hint of an agent request MUST restore the profile and the capabilities the agent had (`permissions-request.test.ts`).
