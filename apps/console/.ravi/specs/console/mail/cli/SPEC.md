---
id: console/mail/cli
title: "Ravi Mail CLI"
kind: feature
domain: console
capability: mail
feature: cli
tags:
  - mail
  - cli
  - ravi-bot
  - agents
owners:
  - ravi-console
status: draft
normative: true
---

# Ravi Mail CLI

## Intent

Ravi Mail needs a local CLI surface in `ravi.bot` similar to artifacts, while
the commercial control plane and provider rules remain owned by Ravi Console.

The CLI MUST speak Ravi Mail concepts, not provider concepts.

The CLI is a late-stage consumer surface. Ravi Mail MUST first expose and test
server-side SDK/service contracts for domains, mailboxes, routes, messages,
decrypt, send, audit, and metering. CLI command implementation MUST wait until
those contracts pass locally and can be exercised through authenticated Console
API calls.

CLI implementation MAY begin in parallel only as a consumer of mocked or local
Console contracts. If a server contract is missing, the CLI task MUST add the
expected request/response shape to this spec or a server task handoff instead of
inventing behavior in `ravi.bot`.

## Command Shape

The initial CLI SHOULD be grouped under:

```text
ravi mail
```

Candidate subcommands:

```text
ravi mail domains list
ravi mail domains show <domain>
ravi mail domains create <domain>
ravi mail domains verify <domain>
ravi mail domains check <domain>
ravi mail domains disable <domain>

ravi mail mailboxes list
ravi mail mailboxes create <address-or-local-part> --domain <domain>
ravi mail mailboxes show <mailbox>
ravi mail mailboxes disable <mailbox>

ravi mail routes list --mailbox <mailbox>
ravi mail routes create --domain <domain> --match <pattern> --mailbox <mailbox>

ravi mail messages list --mailbox <mailbox>
ravi mail messages show <message>
ravi mail messages read <message>

ravi mail send --to <email> --subject <subject> --body <text>
ravi mail send --from <mailbox> --to <email> --subject <subject> --body <text>
ravi mail reply <message> --body <text>
```

The final command names MAY change after implementation study, but the CLI MUST
cover:

- listing configured domains;
- creating customer-managed domain claims only through the Console API;
- showing custom-domain ownership, inbound, and outbound readiness separately;
- running/refreshing DNS readiness checks through the Console API;
- listing and creating mailboxes;
- disabling a managed mailbox without deleting encrypted historical data;
- listing messages without decrypting body by default;
- reading a message through explicit decrypt;
- sending/replying from an authorized mailbox;
- using the agent/user default mailbox unless `--from` is provided.

The Console CLI HTTP contract for mailbox cleanup is:

```text
POST /api/cli/mail/mailboxes/:mailbox/disable
```

`:mailbox` MAY be the mailbox id or normalized address. The operation MUST be
idempotent, require mail manage/write authorization, disable active routes for
the mailbox, sync provider inbound routing when configured, and return only
sanitized mailbox/route status metadata.

Custom-domain CLI commands MUST remain thin Console clients. They MUST NOT
perform provider DNS setup, Cloudflare API calls, billing decisions, route
policy, or ownership verification locally in `ravi.bot`.

Custom-domain CLI responses MUST hide provider ids and raw provider payloads.
They MAY show sanitized DNS setup state, readiness booleans, expected record
instructions, and Ravi-owned domain/mailbox/route ids.

Message list/show output MUST expose only safe metadata. It MAY expose
`fromHash`/`toHashesJson` for correlation, but it MUST NOT expose plaintext
external sender or recipient addresses by default. Plaintext sender details are
available only through an explicit decrypt operation such as
`ravi mail messages list --addresses`, `ravi mail messages show --addresses`,
`ravi mail messages read <message> --payload address_summary`,
`--payload headers`, or `--payload raw_mime`.

Mail access assignment MUST NOT be managed through `ravi mail grants` in v1.
Agent-to-mailbox assignment belongs to the existing Ravi agent/project
permission surface.

If `--from` is omitted, the CLI MUST use the actor/agent default mailbox when
one exists. If multiple mailboxes exist and no default is configured, the CLI
MUST ask for an explicit `--from` or return a clear Ravi-safe error.

## Security

CLI access MUST use the Console cloud auth boundary.

Local auth/config work MAY happen in parallel so tests can authenticate against
Console, but this work MUST remain generic transport setup. It MUST NOT encode
mail policy, provider adapter behavior, encryption decisions, or mailbox access
semantics.

The CLI MUST NOT store decrypted email bodies durably by default.

The CLI MUST NOT print full decrypted payloads in JSON unless the user
explicitly requests a read/decrypt operation.

Every read/decrypt/send operation through CLI MUST create the same audit events
as Console UI or agent tools.

Outbound send MUST persist an encrypted local/cloud message copy before calling
the provider data plane. The persisted `mail_messages.id` MUST be the same
message id used in the cipher AAD so future authorized decrypt/read operations
can verify scope correctly.

## Open Source Boundary

The `ravi.bot` CLI MAY contain generic command plumbing and local UX for Ravi
Mail. It MUST NOT embed proprietary provider specs, pricing, Cloudflare adapter
details, billing rules, or enterprise policy.

Provider-specific and commercial behavior remains in Ravi Console.

## Acceptance Criteria

- `ravi mail` can discover available mailboxes for the authenticated user/agent.
- `ravi mail domains show` distinguishes ownership verification, inbound
  readiness, and outbound readiness.
- List commands do not decrypt message content.
- Read commands decrypt only one requested message/attachment.
- Send commands require outbound send permission for the selected mailbox.
- CLI errors do not leak cross-tenant mailbox existence.
- CLI custom-domain commands do not implement Console/provider policy in OSS.
