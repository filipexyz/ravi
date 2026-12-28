---
id: console/channels/omni
title: "Omni WhatsApp Channel Control"
kind: feature
domain: console
capability: channels
feature: omni
tags:
  - channels
  - omni
  - whatsapp
  - cloudflare-workers
  - security
owners:
  - ravi-console
status: draft
normative: true
---

# Omni WhatsApp Channel Control

## Intent

This spec defines the v1 contract for Ravi Console to manage WhatsApp channel
instances hosted by Omni.

The goal is to guarantee secure communication between Console and Omni before
managed runtime, project routing, or agent dispatch exists.

## Boundary

Omni owns WhatsApp process/session mechanics.

Ravi Console owns organization identity, user authorization, instance metadata,
credential custody policy, audit, and user-facing channel lifecycle.

The channel-control Worker owns all privileged Omni API calls.

The Vercel runtime MUST NOT call Omni directly and MUST NOT hold
`OMNI_SERVICE_API_KEY`.

## Omni Facts Used By This Spec

Omni exposes REST endpoints under `/api/v2` and accepts API keys through:

- `x-api-key`;
- `Authorization: Bearer <key>`;
- `api_key` query param.

Ravi MUST use `x-api-key` for server-to-server calls. Query-string API keys are
forbidden.

Omni API keys support:

- wildcard scopes such as `*`;
- namespace scopes such as `instances:*`;
- exact scopes such as `messages:send`;
- `instanceIds`, where `null` means all instances and an array restricts access.

Omni stores only API key hashes. Plaintext keys are available only at creation
time, so channel-control MUST encrypt and persist per-instance keys immediately
after creating them.

## Host Exposure

Production Omni hosts MUST be reachable by channel-control through a private or
protected ingress, such as Cloudflare Tunnel plus Cloudflare Access service
tokens.

The Omni API MUST NOT be exposed as an unauthenticated public administrative
surface.

If a direct public hostname is temporarily used during bootstrap, it MUST use TLS
and MUST be replaced by protected ingress before enterprise/customer traffic.

Omni CORS SHOULD be empty or restricted to trusted operator origins. Browser
traffic MUST NOT depend on Omni CORS.

Omni docs, OpenAPI, and admin diagnostic routes SHOULD be protected from public
internet access by the same ingress boundary when the host is production.

## Channel-Control Worker

The Worker SHOULD be named `ravi-channel-control`.

The Worker SHOULD be served from a Ravi-owned internal/control hostname, for
example `channels.ravi.bot` or another operator-approved hostname.

The Worker MUST have these secret/config bindings:

```text
RAVI_CHANNELS_ROOT_WRAP_KEY_BASE64
RAVI_CHANNELS_VERCEL_HMAC_KEY_CURRENT
RAVI_CHANNELS_VERCEL_HMAC_KEY_CURRENT_ID
RAVI_CHANNELS_VERCEL_HMAC_KEY_PREVIOUS optional
RAVI_CHANNELS_VERCEL_HMAC_KEY_PREVIOUS_ID optional
RAVI_CHANNELS_OMNI_BASE_URL
RAVI_CHANNELS_OMNI_SERVICE_API_KEY
RAVI_CHANNELS_OMNI_ACCESS_CLIENT_ID optional
RAVI_CHANNELS_OMNI_ACCESS_CLIENT_SECRET optional
```

The Worker MAY access Console Postgres through Hyperdrive, following the same
security posture as `console/connectors`.

## Vercel Configuration

Vercel MAY store only:

```text
RAVI_CHANNELS_CONTROL_URL
RAVI_CHANNELS_VERCEL_HMAC_KEY_CURRENT
RAVI_CHANNELS_VERCEL_HMAC_KEY_CURRENT_ID
RAVI_CHANNELS_VERCEL_HMAC_KEY_PREVIOUS optional
RAVI_CHANNELS_VERCEL_HMAC_KEY_PREVIOUS_ID optional
```

Vercel MUST NOT store:

- `OMNI_SERVICE_API_KEY`;
- per-instance Omni API keys;
- WhatsApp session credentials;
- QR payloads;
- pairing codes;
- channel root wrap keys.

## Console API To Worker Contract

Vercel authenticates the user, resolves organization membership, checks the
caller has organization channel administration permission, then signs a Worker
request.

The Worker receives Ravi actor context in the JSON body. It MUST NOT trust actor
context unless HMAC is valid.

The browser-facing Console API MAY expose ergonomic HTTP verbs such as
`GET /api/internal/channels/whatsapp/instances` and
`DELETE /api/internal/channels/whatsapp/instances/:id`.

The Worker-facing routes SHOULD be POST-only so Vercel can include actor
context, request metadata, and idempotency data in the signed body. Suggested v1
Worker routes:

```text
POST /ui/channels/whatsapp/instances/list
POST /ui/channels/whatsapp/instances
POST /ui/channels/whatsapp/instances/:id/show
POST /ui/channels/whatsapp/instances/:id/connect
POST /ui/channels/whatsapp/instances/:id/qr
POST /ui/channels/whatsapp/instances/:id/pair
POST /ui/channels/whatsapp/instances/:id/disconnect
POST /ui/channels/whatsapp/instances/:id/restart
POST /ui/channels/whatsapp/instances/:id/logout
POST /ui/channels/whatsapp/instances/:id/rotate-key
POST /ui/channels/whatsapp/instances/:id/disable
POST /ui/channels/whatsapp/instances/:id/delete
POST /ui/channels/hosts/health
```

All mutating routes except transient QR retrieval MUST include an
`Idempotency-Key` header or body `clientRequestId`.

Idempotency records MUST NOT store QR payloads or pairing codes. If a pairing
operation is replayed, the stored replay response MUST be redacted and MUST NOT
return the original pairing code again.

All responses MUST be safe for browser display.

## Create Instance Flow

```text
Console UI
  -> Vercel validates user/org
  -> Vercel HMAC signs POST /ui/channels/whatsapp/instances
  -> channel-control validates HMAC and permission context
  -> channel-control calls Omni with service key:
       POST /api/v2/instances
  -> Omni creates whatsapp-baileys instance
  -> channel-control calls Omni with service key:
       POST /api/v2/keys
       instanceIds=[external_instance_id]
  -> channel-control encrypts per-instance key
  -> channel-control saves channel_instance + credential metadata
  -> channel-control audits and returns safe instance state
```

The Omni instance name SHOULD be Ravi-generated and non-PII, for example
`ravi-channel-<channel_instance_id>`.

The Console display name MAY be user supplied.

The Worker MUST persist the Console channel instance before returning QR or
pairing flows.

## Omni Instance Create Request

The Worker SHOULD create WhatsApp instances using:

```json
{
  "name": "ravi-channel-<channel_instance_id>",
  "channel": "whatsapp-baileys"
}
```

Additional Omni agent/session fields MUST NOT be populated for v1 unless needed
for WhatsApp connectivity. Runtime ownership is deferred.

## Per-Instance Key Request

The Worker MUST create a per-instance key with:

```json
{
  "name": "ravi-channel-instance-<channel_instance_id>",
  "description": "Ravi Console scoped key for one WhatsApp channel instance",
  "scopes": [
    "instances:read",
    "instances:write",
    "messages:send",
    "chats:read",
    "events:read",
    "persons:read"
  ],
  "instanceIds": ["<omni_instance_id>"]
}
```

The per-instance key MUST NOT include `*`, `keys:*`, `keys:read`, or
`keys:write`.

If v1 does not send messages yet, `messages:send` MAY be omitted until the first
outbound smoke test or runtime feature needs it.

## QR And Pairing

QR and pairing code responses are sensitive operational secrets.

The Worker MAY return QR or pairing payloads to Vercel for immediate browser
display after verifying user authorization.

QR payloads and pairing codes MUST NOT be stored in durable product tables,
audit metadata, or logs.

QR responses SHOULD include:

```json
{
  "channelInstanceId": "uuid",
  "status": "qr_pending",
  "qr": {
    "format": "data_url|text",
    "value": "...",
    "expiresAt": "iso8601|null"
  }
}
```

The UI SHOULD poll status instead of repeatedly generating QR codes.

## Status Mapping

The Worker MUST normalize Omni status into Console channel status.

Suggested mapping:

```text
Omni missing/not found       -> deleted or degraded
Omni connecting + QR exists  -> qr_pending
Omni connecting              -> provisioning
Omni connected               -> connected
Omni disconnected/logged out -> disconnected
Omni unhealthy/error         -> degraded
Console disabled            -> disabled
Console deleting            -> deleting
```

The raw Omni status MAY be stored in safe metadata, but UI and public APIs MUST
use Console status values.

## Key Rotation

Per-instance key rotation MUST:

1. create a new Omni API key scoped to the same Omni `instanceId`;
2. encrypt and persist the new plaintext key;
3. mark the previous credential as `rotated`;
4. revoke or disable the previous Omni key when Omni supports it;
5. audit the operation with key prefixes only.

If revocation of the previous key fails, the channel instance SHOULD move to
`degraded` and expose `channel_key_rotation_failed`.

## Delete And Disable

Disable MUST stop new Console operations without deleting Omni session state.

Delete MUST be a soft delete in Console first. It MAY then call Omni logout,
disconnect, delete, and key revocation depending on operator policy.

Deleting one Console channel instance MUST NOT delete or revoke any other Omni
instance or key.

## Inbound Messages

Inbound WhatsApp message dispatch is out of scope for this spec.

Until a runtime or message-ingress spec exists, channel-control MUST NOT deliver
inbound WhatsApp message bodies to agents, triggers, inbox, or automations.

Operational events MAY record safe metadata such as instance id, event type,
timestamp, and request id. They MUST NOT persist message body, media, contact
PII, or raw WhatsApp payloads under this spec.

## Error Model

Omni errors MUST be mapped to channel errors:

```text
401/403 from Omni        -> channel_provider_error or channel_host_unavailable
404 instance             -> channel_instance_not_found
409/conflict             -> channel_operation_conflict
429                      -> channel_rate_limited
5xx/network timeout      -> channel_host_unavailable
QR unavailable           -> channel_qr_unavailable
pairing unavailable      -> channel_pairing_unavailable
validation failure       -> channel_payload_invalid
missing idempotency key  -> channel_idempotency_required
```

Operator logs MAY include Omni status code and Omni request id. They MUST NOT
include API keys, QR payloads, pairing codes, WhatsApp session data, or message
bodies.

## Acceptance Criteria

- Creating an instance results in exactly one Console `channel_instance` row and
  one encrypted per-instance credential.
- The per-instance Omni key is restricted to exactly one Omni `instanceId`.
- A per-instance key cannot list, mutate, or send through another Omni instance.
- Vercel can list and manage instances only through HMAC-signed Worker calls.
- Browser responses contain no Omni API key, service key, WhatsApp auth state,
  or raw Omni internal credential data.
- QR and pairing payloads are displayed only transiently and are absent from DB,
  audit metadata, and logs.
- A simulated Vercel-only compromise cannot call Omni because Vercel has no Omni
  key.
- A simulated stale HMAC request is rejected.
- Inbound message bodies are not dispatched or persisted by this v1 contract.
