---
id: console/channels
title: "Console Channels"
kind: capability
domain: console
capability: channels
tags:
  - channels
  - messaging
  - whatsapp
  - enterprise
  - security
owners:
  - ravi-console
status: draft
normative: true
---

# Console Channels

## Intent

Console Channels are Ravi-owned communication surfaces managed by Ravi Cloud.

They let an organization connect messaging accounts such as WhatsApp, Telegram,
Slack, or other channel providers to Ravi without exposing provider or channel
runtime credentials to browsers, agents, or the open-source local runtime.

Channels are not agent runtimes. They are the secure connection layer that can
later feed managed runtimes, inboxes, automations, or manual operator tools.

## Boundary

Channel management belongs to Ravi Console.

The local runtime (`src/`, the daemon and the CLI) MUST NOT contain channel host
policy, enterprise security posture, billing rules, or managed Omni
provisioning logic. The Console's own code for them is published in this
repository under the MIT license (`apps/console`, module `channels`,
distribution `cloud`) and is not part of the open distribution; the operator's
hosts, addresses and credentials are configuration outside the repository.

Channel instances MUST be modeled as Ravi-owned organization resources. Raw
provider identifiers and host identifiers are provenance, not Ravi business
identity.

Project routing, runtime dispatch, agent session execution, contact CRM
assignment, and automation policy are out of scope for this capability unless a
feature spec explicitly adds them.

## Scope

The first production channel is WhatsApp through Omni.

Channel instances are organization-scoped in v1:

- a channel instance belongs to exactly one Ravi organization;
- a channel instance does not belong to a project in v1;
- project bindings MAY be added later without changing channel ownership;
- multiple channel instances MAY exist in the same organization.

## Security Posture

The Console UI MUST never receive a raw channel credential, Omni service key,
per-instance Omni API key, WhatsApp auth material, or QR payload in logs.

The Vercel runtime MUST NOT hold the Omni service API key.

The Vercel runtime MAY hold only a rotating HMAC secret used to authenticate to a
Cloudflare Worker channel-control boundary.

All channel host calls that require Omni credentials MUST execute inside a
Cloudflare Worker that owns the relevant Secrets Store bindings and encrypted
credential vault operations.

Agents MUST NOT receive raw channel credentials. Future agent or runtime actions
MUST call a Ravi broker/service through capability ids such as
`whatsapp.message.send`.

## Architecture

```text
Console UI
  -> Console API on Vercel
  -> Cloudflare Worker channel-control
  -> Omni host
  -> WhatsApp
```

The browser authenticates only with Console. Browser code MUST NOT call Omni
directly and MUST NOT call channel-control with channel credentials.

Vercel validates the Ravi user and organization membership, then calls
channel-control using HMAC server-to-server authentication.

The channel-control Worker validates HMAC, performs authorization preflight
against Console-owned data, decrypts or reads only the needed channel credential,
calls Omni, writes audit, and returns a safe response.

## Data Model

The channel domain SHOULD support:

```text
channel_hosts
  id
  provider                    -- "omni"
  display_name
  environment                 -- production | staging | development
  region nullable
  tenant_mode                 -- shared | dedicated
  control_base_url_ref        -- secret/config ref, never exposed to users
  status                      -- active | degraded | disabled
  capacity_json
  health_json
  last_health_at nullable
  created_at
  updated_at

channel_instances
  id
  organization_id
  host_id
  channel                     -- "whatsapp"
  provider                    -- "omni"
  external_instance_id        -- Omni instance id
  external_instance_name
  display_name
  phone_e164 nullable
  phone_display nullable
  status                      -- provisioning | qr_pending | connected | disconnected | degraded | disabled | deleting | deleted
  connection_state            -- provider-safe state string
  created_by_user_id nullable
  last_connected_at nullable
  last_disconnected_at nullable
  last_health_at nullable
  deleted_at nullable
  metadata_json               -- safe operational metadata only
  created_at
  updated_at

channel_instance_credentials
  id
  channel_instance_id
  organization_id
  credential_kind             -- "omni_instance_api_key"
  key_prefix
  ciphertext
  nonce
  aad_hash
  wrapped_dek
  dek_key_version
  payload_key_version
  status                      -- active | rotated | revoked | tampered
  expires_at nullable
  created_at
  updated_at

channel_instance_events
  id
  organization_id
  channel_instance_id nullable
  host_id nullable
  event_type
  severity                    -- info | warning | error
  request_id
  actor_type nullable
  actor_id nullable
  safe_metadata_json
  created_at

channel_operation_idempotency
  id
  organization_id
  channel_instance_id nullable
  idempotency_key
  operation
  request_hash
  status                      -- started | completed | failed
  response_json nullable
  expires_at
  created_at
  updated_at
```

Product tables MUST NOT store raw Omni API keys, WhatsApp auth state, QR
payloads, pairing codes, cookies, or session files.

## Credential Rules

The Omni service API key is an infrastructure secret. It MUST live only in
Cloudflare Secrets Store or an equivalent enterprise secret manager bound to the
channel-control Worker.

Each Omni-backed channel instance MUST have its own Omni API key scoped to that
single Omni `instanceId`.

Per-instance Omni API keys MUST:

- be created by channel-control using the Omni service key;
- include `instanceIds=[external_instance_id]`;
- exclude `keys:*`;
- exclude access to unrelated instances;
- be encrypted before persistence if stored outside Secrets Store;
- never be returned to the browser, Vercel logs, agents, local runtimes, or
  audit metadata.

The service key SHOULD be used only for host provisioning, per-instance key
creation, key rotation, key revocation, and disaster recovery.

Normal instance operations SHOULD use the encrypted per-instance API key after
the instance is provisioned.

## HMAC Boundary

Vercel-to-channel-control calls MUST use the same class of rotating HMAC
boundary as `console/connectors`:

- `X-Ravi-Hmac-Timestamp`;
- `X-Ravi-Hmac-Key-Id`;
- `X-Ravi-Hmac-Signature`;
- signature over `timestamp + "\n" + method + "\n" + path + "\n" + sha256(body)`;
- 5 minute maximum replay window;
- current and previous key overlap during rotation.

HMAC keys authenticate Vercel to the Worker. They MUST NOT decrypt channel
credentials.

## Public Console Surface

Console SHOULD expose user-facing channel management under organization
settings or an organization-level channels area.

The current Channels page is an operator/bootstrap surface only. Before
customer-facing rollout, the UX MUST be revisited as a guided connection flow:
create instance, scan/pair, verify health, test inbound/outbound, and show the
next useful product action. The customer-facing UI SHOULD NOT expose raw
provider jargon, JSON diagnostics, or operational implementation details as the
primary experience.

The v1 UI SHOULD support:

- list organization WhatsApp instances;
- create a WhatsApp instance;
- show status;
- request QR code or pairing code;
- connect or reconnect;
- disconnect;
- restart;
- rotate the per-instance API key;
- disable or delete the instance.

The UI MUST make the organization owner/admin boundary clear before creating or
removing a channel instance.

## Audit

The Console MUST audit:

- channel host health changed;
- channel instance create requested;
- channel instance provisioned;
- QR or pairing code requested;
- channel instance connected;
- channel instance disconnected;
- channel instance restart requested;
- channel instance disabled;
- channel instance deleted;
- per-instance API key created;
- per-instance API key rotated;
- per-instance API key revoked;
- Omni host operation failed;
- channel credential tamper detected.

Audit metadata MUST include Ravi actor, Ravi organization, channel instance id
when known, host id when known, operation, request id, and safe provider
provenance.

Audit metadata MUST NOT include raw credentials, QR payloads, pairing codes,
WhatsApp session data, message bodies, cookies, or bearer tokens.

## Observability

Channel operations MUST be observable across every boundary in the call chain:

```text
browser action
  -> Console API request id
  -> channel-control Worker request id
  -> Omni request outcome
  -> channel audit/event row
  -> Sentry issue or warning when the operation fails
```

Handled operational failures MUST still be captured. Returning a safe JSON error
to the browser is not enough for enterprise operation.

The Console API and channel-control Worker SHOULD capture Sentry events for:

- Omni host unavailable;
- Omni authorization or scope failure;
- Omni resource not found when operating a Ravi channel instance;
- provisioning failures;
- per-instance key creation/rotation failures;
- credential decrypt/tamper failures;
- HMAC authentication failures;
- unexpected Worker or Console exceptions.

Sentry context SHOULD include request id, operation, public error code, provider,
host id, channel instance id, and organization id when available.

Sentry context MUST NOT include raw Omni API keys, HMAC keys, Cloudflare Access
secrets, QR payloads, pairing codes, raw provider payloads, WhatsApp session
material, message bodies, cookies, bearer tokens, or encrypted plaintext.

High-cardinality identifiers SHOULD live in Sentry context rather than indexed
tags unless they are needed for operator filtering.

## Error Model

Public channel errors SHOULD use coarse codes:

- `channel_unauthorized`
- `channel_permission_required`
- `channel_host_unavailable`
- `channel_instance_not_found`
- `channel_instance_unavailable`
- `channel_idempotency_required`
- `channel_operation_conflict`
- `channel_rate_limited`
- `channel_payload_invalid`
- `channel_qr_unavailable`
- `channel_pairing_unavailable`
- `channel_key_rotation_failed`
- `channel_provider_error`

Provider detail MAY exist in secure operator logs, but MUST NOT leak to normal
UI/API responses.

## Deferred Scope

The following are intentionally deferred:

- runtime/agent dispatch from inbound messages;
- project-level channel bindings;
- contact ownership and CRM routing;
- message storage;
- message replay;
- automation triggers from WhatsApp events;
- billing/metering by message or instance;
- multi-host scheduling and automatic host migration.

## Acceptance Criteria

- A user can create and inspect an organization-scoped WhatsApp channel instance
  without any browser-visible Omni key.
- Vercel can manage channels only through HMAC-authenticated Worker calls.
- A Vercel-only compromise cannot read or use the Omni service key.
- Every instance has a scoped Omni API key restricted to its own Omni
  `instanceId`.
- Removing or disabling one instance does not affect other instances in the
  organization.
- No runtime, project routing, or agent dispatch is required for v1 channel
  provisioning.
