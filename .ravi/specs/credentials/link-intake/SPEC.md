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
Socket Mode account keeps the private modal (`credentials/slack-intake`). Any
other turn uses link delivery. The request record MUST NOT require Slack
coordinates: a link request carries `delivery: "link"` and the recipient
contact, and MUST NOT carry a chat coordinate or a remote destination.

## Link delivery

- The recipient MUST be the verified person of the turn (`actorPrincipal`
  `contact:<id>`), never a name in the text, and MUST hold
  `mutate:credentials.secrets:<target>`. The caller MUST hold
  `mutate:credentials.requests:<target>`, as for Slack.
- The link MUST be created only in a private (`dm`) conversation with that
  person. A group, room or channel fails closed with
  `INTAKE_PRIVATE_CHAT_REQUIRED`.
- The recipient MUST have a Console account linked to the contact
  (`ravi link`); otherwise `INTAKE_RECIPIENT_UNLINKED` with the command that
  resolves it.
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
  recipient's linked account before claiming the request, claim it atomically
  for that contact (one use), decrypt it, and write it through the same store
  as the Slack modal. The private key MUST be removed after a store, a failure
  or expiry.
- The agent MUST see only the request id, the link, the status and an opaque
  receipt. The value MUST NOT reach argv, logs, errors, traces, messages or the
  agent; parser and crypto errors MUST be replaced by fixed intake codes.
- `ravi credentials request-status <target> <requestId>` reads the outcome of a
  link request only from the turn (agent and session) that issued it.
- Remote destinations (`remote:`) stay Slack-only.
- Without the Console endpoint the request fails closed with
  `INTAKE_LINK_UNAVAILABLE`; there is no flag and no second path.

## Named fields

Providers with more than one value declare named fields (Omie: `app_key`,
`app_secret`). The page asks for exactly those fields; a missing or extra field
is `INTAKE_SECRET_INVALID`. One field stores its value; several store a JSON
object of the fields.

## Residual risk

The link arrives through the chat, so it can be imitated: the page lives only on
the installation's Console domain and requires login as the recipient. The
JavaScript served by the Console is trusted to encrypt correctly; a compromised
Console could serve a page that does not. The Console never stores the value in
clear.
