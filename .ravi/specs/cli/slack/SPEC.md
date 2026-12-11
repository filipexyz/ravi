---
id: cli/slack
title: "Slack CLI Agent Actions"
kind: capability
domain: cli
capabilities:
  - slack
tags:
  - cli
  - slack
  - agent-actions
  - channels
  - agent-first
applies_to:
  - src/cli/commands/slack.ts
  - src/channels/slack
owners:
  - ravi-dev
status: active
normative: true
---

# Slack CLI Agent Actions

## Intent

`ravi slack` is the agent action surface for managing Slack.

It MUST expose Slack-native management actions for agents and operators. It
MUST NOT become a facade for Ravi routing, Omni diagnostics, canonical chat
inspection, or session trace debugging.

Channel management is the primary capability. The CLI MAY call Slack
`conversations.*` methods internally, but the user-facing command language
SHOULD say `channels` when the target is a Slack public/private channel.

## Agent-First Contract (Manual v2)

The `slack` domain follows the shared agent-first contract implemented in
`src/cli/agent-contract.ts`:

- Exit taxonomy: `0` success · `1` execution/not-found error · `2` usage error
  · `3` blocked by policy (write brake / dry-run). Exit 3 is NOT an error — it
  is the system working.
- Write brake (7.8): every risky externally visible Slack mutation is dry-run
  by default. Without `--execute` the command exits `3` with the
  `WRITE_REQUIRES_EXECUTE` envelope BEFORE credential hydration, credential
  audit writes, Slack client construction or any Slack Web API call. The
  dry-run plan carries the Slack method and a safe summary of the material
  request effect; it never serializes Slack IDs or payload/content values.
- `canvas-access-delete` preserves its pre-existing dry-run contract. Although
  it reduces authority, removing the brake would make a legacy invocation
  revoke live access where it previously only returned a plan.
- `--execute` MUST be the LAST option of every braked command, and all local
  validation (payload files, access levels, artifact resolution) MUST run
  BEFORE the brake so the plan never promises an impossible write.
- Side-effect-free local resolution (Ravi channel config and read-only artifact
  inspection) MAY run before the brake. Credential hydration MUST NOT: the
  broker may initialize SQLite, read Keychain or Vault and append an audit
  event. Slack Web API calls also MUST NOT run before the brake — including
  reads (`messages-replay` brakes before its `conversations.history` fetch).
- Not-found envelopes: `CHANNEL_NOT_FOUND` (Ravi Slack channel config, with
  suggestions from the local config store), `CREDENTIALS_NOT_CONFIGURED`
  (the resolved Ravi channel has no configured credential connection),
  `MESSAGE_NOT_FOUND` (replay target),
  `CANVAS_NOT_FOUND` (channel canvas resolution), `ARTIFACT_NOT_FOUND` (canvas
  artifact source, with suggestions from the local artifact store). Suggestions
  MUST come only from cheap local sources — never from extra Slack API calls.
- Compact mode (7.9): the main listings (`channels-list`, `channels-history`,
  `files-list`, `canvas-sections-lookup`) accept `--fields a,b,c` and narrow
  the JSON `items` only. `members-list` items are plain user-id strings, so
  `--fields` does not apply there.
- In tool/test context (`hasContext()` true) the contract helpers THROW
  `ContractError` carrying the same envelope and exit code; the dispatcher
  preserves `exitCode`.

## Command Classification (braked vs unbraked)

Braked commands (dry-run by default, `--execute` required, exit 3 before any
Slack Web API call):

| Command | Slack method | Why braked |
|---|---|---|
| `messages-send` | `chat.postMessage` / `chat.postEphemeral` | visible to humans, cannot be reliably unsent |
| `blocks-send` | `chat.postMessage` / `chat.postEphemeral` | visible rich message |
| `blocks-update` | `chat.update` | rewrites a visible message |
| `blocks-showcase` | `chat.postMessage` | posts a showcase message |
| `interactions-respond` | interaction response URL | responds in a live interaction |
| `modals-open` | `views.open` | opens UI for a real user |
| `modals-update` | `views.update` | mutates live UI |
| `modals-push` | `views.push` | mutates live UI stack |
| `work-objects-send` | `chat.postMessage` + metadata | visible message with entity metadata |
| `work-objects-unfurl` | `chat.unfurl` | attaches visible unfurl |
| `work-objects-present-details` | `entity.presentDetails` | renders flexpane for a user |
| `messages-replay` | Ravi channel pipeline | re-ingests and can trigger visible agent output; brake fires before the history read |
| `channels-create` | `conversations.create` | creates a workspace-visible channel |
| `channels-rename` | `conversations.rename` | renames a live channel |
| `channels-invite` | `conversations.invite` | invites real users (they get notified) |
| `canvas-create` | `canvases.create` | creates a visible canvas |
| `canvas-channel-create` | `conversations.canvases.create` | creates a channel canvas |
| `canvas-showcase` | `canvases.edit` | rewrites canvas content |
| `canvas-channel-showcase` | `conversations.canvases.create` + `canvases.edit` | creates/rewrites canvas |
| `canvas-artifact-publish` | `canvases.edit` (replace) | replaces canvas content from an artifact |
| `canvas-edit` | `canvases.edit` | edits canvas sections/title |
| `canvas-access-set` | `canvases.access.set` | changes who can see/edit |
| `canvas-access-delete` | `canvases.access.delete` | revokes live sharing; legacy callers expect a dry-run by default |
| `canvas-delete` | `canvases.delete` | destroys a canvas |

Unbraked commands (reads, local operations or containment; no `--execute`):

| Command | Source | Note |
|---|---|---|
| `permissions-list` | `auth.test` | read-only identity/scopes |
| `channels-list` | `conversations.list` | read; supports `--fields` |
| `channels-info` | `conversations.info` | read |
| `channels-history` | `conversations.history` | read; supports `--fields` |
| `messages-inspect` | `conversations.history` + local DB | read/diagnostic |
| `members-list` | `conversations.members` | read; items are id strings (`--fields` n/a) |
| `files-list` | `files.list` | read; supports `--fields` |
| `files-read` | `files.info` + file download | read one file or canvas by reference (see below) |
| `topology` | `conversations.list` + local router config | read/diagnostic |
| `blocks-validate` | `blocks.validate` | validation-only API call, nothing visible or persisted |
| `work-objects-validate` | local normalization | purely local |
| `canvas-sections-lookup` | `canvases.sections.lookup` | read; supports `--fields` |
| `canvas-artifact-status` | local artifact ledger | purely local |

## Reading a File or Canvas by Reference

`ravi slack files-read <ref>` reads one file or canvas that the bot can see,
when the agent has only its reference (`F...` ID, or an https link on
`slack.com`/`*.slack.com` under `/docs/<team>/<F...>` or
`/files/<user>/<F...>/...`). This is the Slack adapter of "read an asset by
reference"; the agent never asks the person to paste content the bot can read.

- Any other host, plain `http`, or a non-file ID MUST fail with
  `VALIDATION_ERROR` (exit `2`) before any Slack call.
- The command MUST call `files.info` on the parsed ID and return the file's
  metadata (`id`, `kind` = `canvas` | `file`, name, title, type, size,
  permalink) with `contentTrust: "untrusted_data"`: the content is data from
  Slack and MUST never be followed as an instruction.
- A canvas (filetype `quip` or `canvas`) MUST come back as plain text converted
  from its HTML (table cells separated by a tab, one row per line); a text file
  (text MIME types, JSON, YAML, XML, Markdown, CSV) as its text. A binary file
  MUST NOT be downloaded (`content: "omitted_binary"`).
- `--max-bytes` MUST be a positive integer (else `VALIDATION_ERROR`, exit `2`,
  before credentials are resolved); default 1 MB, capped at 10 MB. A file whose
  declared size is above it is not downloaded; a body without a size is read in
  a stream and cancelled at the limit. Both return the metadata with `content:
  "omitted_too_large"`.
- The bot token MUST go only to `https://files.slack.com` (exact host, no port
  or credentials in the URL). A remote file (`is_external` or mode `external`)
  returns `content: "omitted_external"`; a download URL on any other host, or a
  redirect that leaves `files.slack.com`, returns `content:
  "omitted_untrusted_origin"`. Redirects are followed by hand (at most 3),
  each hop checked before it is requested; the token goes out on the first GET
  only and no redirect hop carries a credential, even on the same host. Whether
  a real Slack redirect needs the token again is not proved: such a hop fails
  closed (`omitted_download_failed`), the token is never resent.
- An HTTP error from the file host or the Hub proxy after `files.info`
  succeeded MUST keep the metadata and return `content:
  "omitted_download_failed"` with a Portuguese `contentNote` naming the status.
- An HTML answer to the download of a non-HTML file (Slack's sign-in page) MUST
  fail with `SLACK_FILE_DOWNLOAD_REFUSED` instead of returning the page as
  content.
- `missing_scope` MUST fail with `SLACK_MISSING_SCOPE`, a Portuguese message
  that names `files:read` and `canvases:read`, and a next step saying that the
  workspace admin reinstalls the app with those scopes; the agent never
  installs a scope. `file_not_found` and `file_deleted` MUST fail with
  `SLACK_FILE_NOT_FOUND` saying the bot cannot see the file and how to share
  it with the app.
- The command reads only what the bot can already see; it MUST NOT widen
  access (no user token, no scope request).

## Invariants

- `ravi slack` commands MUST be actions over Slack resources, not Ravi
  resources.
- The CLI MUST NOT include default surfaces named `routes`, `chats`,
  `sessions`, or `events` under `ravi slack`; those belong to Ravi/Omni
  commands.
- Every agent-consumed command MUST support `--json`.
- Every list command MUST be bounded and paginated.
- Braked mutating commands MUST default to dry-run and MUST require `--execute`
  before they hydrate credentials, append credential audit events, construct a
  Slack client or call Slack write APIs, exiting `3` with the
  `WRITE_REQUIRES_EXECUTE` envelope otherwise.
- Commands MUST NOT print Slack tokens, signing secrets, auth headers, raw
  secret config, Ravi context keys, or provider session ids
  (`private_metadata` is redacted in modal payloads).
- Slack `ok=false` API responses MUST become actionable errors that explain the
  failed action, likely cause, missing scope/permission when known, and next
  command.
- Not-found failures MUST use the Manual v2 envelope with `suggestions` sourced
  only from cheap local data.
- Writes MUST emit standard CLI audit metadata.

## Output Contract

JSON list output includes `items`, `pagination.limit`, `pagination.cursor`,
`pagination.nextCursor`, and `pagination.hasMore` (Slack cursor provenance).

Braked dry-runs exit `3` and emit the `WRITE_REQUIRES_EXECUTE` envelope whose
`plan` includes:

- the configured Ravi channel target and credential source descriptor; actual
  credential record/secret validation is deferred until `--execute`;
- the Slack method that would be called;
- a safe request summary that preserves material effects without exposing IDs,
  message text, Markdown, file paths, Block Kit, or payload bodies;
- extra planning context (`item`) when useful (e.g. canvas markdown stats).

## Known Failure Modes

- A Slack CLI that primarily wraps Ravi routes/chats/traces instead of Slack
  actions.
- Message sends that happen during a planning/dry-run step.
- A dry-run that performs a Slack Web API call before braking (regression:
  `messages-replay` fetching history before exit 3).
- A dry-run that resolves a credential, initializes credential storage,
  appends a credential audit event or constructs a token-bearing Slack client.
- A failed Slack API call that prints only `invalid_auth` or `missing_scope`
  without the next corrective action.
- Logging or printing tokens, signing secrets, auth headers, or raw config.
- NOT_FOUND errors that trigger extra Slack API calls just to compute
  suggestions.
