---
id: credentials/link-intake
title: Credential request by one-time link, from any conversation
kind: capability
domain: credentials
capabilities:
  - link-intake
tags:
  - security
  - credentials
applies_to:
  - src/credentials/intake.ts
  - src/credentials/link-intake.ts
  - src/cli/commands/credential-intake.ts
owners:
  - ravi-dev
status: active
normative: true
---

# Credential request by one-time link

## Contract

A credential request is core and channel-neutral. `ravi credentials request <target>`
MUST work from any authenticated conversation turn. A Slack turn on a direct
Socket Mode account keeps the private modal (`credentials/slack-intake`); a
Slack turn on another Slack account is refused. A turn in any other channel
uses link delivery. The request record MUST NOT require Slack
coordinates: a link request carries `delivery: "link"` and the recipient
contact, and MUST NOT carry a chat coordinate or a remote destination.

## Link delivery

- The turn MUST be the installation owner's own turn in their private
  conversation, classified by the same resolver as connectors and
  `ravi pages read` (`resolveOperatorTurnClassification`): the owner wrote it,
  in a direct conversation of theirs. A relay (`sessions send|ask`), a
  forwarded human request, a routine, a trigger or another person's turn fails
  closed with `INTAKE_RECIPIENT_DENIED`; a group, room or channel (even the
  owner's) with `INTAKE_PRIVATE_CHAT_REQUIRED`. The recipient is that owner's
  contact, never a name in the text, and MUST hold
  `mutate:credentials.secrets:<target>`. The caller MUST hold
  `mutate:credentials.requests:<target>`, as for Slack.
- The recipient MUST have a Console account linked to the contact
  (`ravi link`); otherwise `INTAKE_RECIPIENT_UNLINKED` with the command that
  resolves it.
- The recipient's Console account MUST be the account this installation is
  logged in as (its owner). Anyone else fails closed with
  `INTAKE_RECIPIENT_NOT_OWNER` before a request row, a key or a Console request
  exists. The Console enforces the same rule on its side. If the Console
  refuses the link, the local request is cancelled.
- The link the Console returns MUST be `https`, on the origin of the
  installation's Console login, with path `/credential/<token>` and nothing
  else (no query, fragment or credentials, not even an empty `?` or `#`); anything else is
  `INTAKE_LINK_UNAVAILABLE`.
- The request sent to the Console MUST name the asking agent, so the page shows
  who asked, from which installation and through which agent.
- The installation MUST create a fresh P-256 key pair per request, keep the
  private key only in a 0600 file under the state directory, and send only the
  public key to the Console. A Console refusal or an unlinked recipient MUST
  leave no private key behind.
- The Console page (`/credential/<token>`) MUST require login as the recipient's
  linked account, collect the provider's named fields, and encrypt them in the
  browser: ECDH P-256, HKDF-SHA256 (salt = request id, info =
  `ravi-credential-intake-v1`), AES-256-GCM with the request id as additional
  data. The Console stores only the envelope and hands it out once.
- The installation MUST verify that the Console account that submitted is the
  recipient's linked account and still the installation owner, that the
  deadline has not passed at the moment the Console's answer is in hand (the
  clock is read after the fetch returns; an envelope sent in time but read
  late is refused with `INTAKE_EXPIRED`), and that the live authority still
  holds: the issuing agent's `credentials.requests` and the recipient's
  `credentials.secrets`, through the shared `authorizeIntakeHandoff` that the
  Slack modal and the remote destination also run. A revocation inside the ten
  minutes wins (`INTAKE_RECIPIENT_DENIED`). Only then it claims the request
  atomically for that contact (one use, `open` → `pending`), and only after the
  claim it decrypts the envelope and writes it through the same store as the
  Slack modal. A claim refusal never decrypts.
- The Console hands the envelope over once. The read that receives it owns
  every outcome: the private key is removed, the local row is closed (`failed`
  with its fixed code, including the store's own code) and the Console is
  told. The one exception is a write the store cannot confirm
  (`INTAKE_RECONCILIATION_REQUIRED`): the row stays `pending`, the target stays
  blocked, the Console is not told it failed, and the read returns that code.
  Nothing retries the write; an operator inspects the destination (RUNBOOK).
- A read the Console answers `consumed` does not hold the envelope: another
  read of the same request does. It MUST NOT remove the key nor close a row
  that is not `open`; it answers the persisted state (`stored`, `failed`,
  `expired`) or `pending`. Only an `open` row past its deadline is closed by
  such a read.
- A `pending` row is answered as `pending` without asking the Console again.
  The answer to `pending` is the same in every case: wait, read the same
  request again, never ask for the value again.
- The read that holds the envelope reads the private key into memory and
  removes the file before it claims the request; if the file cannot be
  removed, the read stops with `INTAKE_STORE_FAILED` before claiming. A process
  that dies after the claim leaves only the `pending` row (target blocked), no
  key. Keys of requests that are not open (gone, claimed, closed) or past
  their deadline are swept on every link operation, so no key outlives its
  request by more than the next one. The sweep is best effort per file: a key
  that cannot be removed is logged with its request id and error code and
  left for the next sweep. A key directory that cannot be listed is logged
  with its error code and retried by the next sweep; a missing directory is
  the first operation and is not logged. Neither failure throws, so a stuck
  file or directory never stops a status read or an open of another request
  (a failure to read a request row still does).
- The page and the agent's reply MUST show the same key fingerprint (first 16
  hex of SHA-256 of the raw public key, in groups of 4). The installation
  computes it itself and fails closed with `INTAKE_LINK_UNAVAILABLE` if the
  Console reports a different one.
- The agent MUST see only the request id, the link, the key fingerprint and the
  status. `request-status` of a link request carries no receipt: nothing
  derived from the value (a hash or a prefix of one would correlate equal
  values across requests) leaves the store. The value MUST NOT reach argv,
  logs, errors, traces, messages or the agent; parser and crypto errors MUST
  be replaced by fixed intake codes.
- `ravi credentials request-status <target> <requestId>` reads the outcome of a
  link request only from the turn (agent and session) that issued it.
- Remote destinations (`remote:`) stay Slack-only.
- Without the Console endpoint the request fails closed with
  `INTAKE_LINK_UNAVAILABLE`; there is no flag and no second path.

## Named fields

Providers with more than one value declare named fields (Omie: `app_key`,
`app_secret`; Slack: `app_token`, `bot_token`, the JSON the Slack store
parses). The page asks for exactly those fields; a missing or extra field
is `INTAKE_SECRET_INVALID`. One field stores its value; several store a JSON
object of the fields.

## Residual risk

The link arrives through the chat, so it can be imitated: the page lives only on
the installation's Console origin (checked by the installation), requires login
as the installation owner, names who asked, the installation and the agent,
and shows the key fingerprint the agent also wrote in the conversation. The
owner's turn counts wherever their session runs (owner decision for
connectors); a link posted where others read it opens only for the owner. The
JavaScript served by the Console is trusted to encrypt correctly; a compromised
Console could serve a page that does not. The Console never stores the value in
clear.
