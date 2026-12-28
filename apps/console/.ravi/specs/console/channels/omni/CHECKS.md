---
id: console/channels/omni
title: "Omni WhatsApp Channel Control Checks"
kind: feature
domain: console
capability: channels
feature: omni
tags:
  - channels
  - omni
  - checks
owners:
  - ravi-console
status: draft
normative: false
---

# Omni WhatsApp Channel Control Checks

## Secret Placement

- Vercel env does not contain `OMNI_SERVICE_API_KEY`.
- Vercel env does not contain any value matching `omni_sk_`.
- Cloudflare Worker secrets contain the Omni service key.
- Database rows do not contain plaintext `omni_sk_`.
- Logs and audit events do not contain Omni keys, QR payloads, pairing codes, or
  WhatsApp session data.

## HMAC Boundary

- Requests without HMAC are rejected.
- Requests with stale timestamps are rejected.
- Requests signed for one path cannot be replayed on another path.
- Previous HMAC key works only during the configured overlap window.

## Omni Scope Isolation

- Created per-instance key has `instanceIds` with exactly one Omni instance id.
- Created per-instance key does not have `*`, `keys:*`, `keys:read`, or
  `keys:write`.
- Using instance A key against instance B status returns forbidden.
- Using instance A key to send through instance B returns forbidden once outbound
  smoke tests exist.

## Browser Safety

- Browser network panel never shows Omni base URL when using the Console UI.
- Browser network panel never shows Omni API keys.
- QR payload responses are marked no-store.
- QR payloads are not copied into audit metadata.
- Pairing code responses are not copied into idempotency rows, audit metadata,
  channel events, or logs.

## Host Exposure

- Production Omni API is not reachable as an open unauthenticated public admin
  API.
- Omni docs/OpenAPI are protected in production.
- Omni CORS does not allow arbitrary browser origins.

## Lifecycle

- Create is idempotent by request id.
- Mutating lifecycle actions without `Idempotency-Key` or `clientRequestId`
  return `channel_idempotency_required`.
- Rotation preserves the instance if previous key revocation fails.
- Disable blocks new operations without deleting Omni session state.
- Disabled instances can still be shown and deleted by organization admins.
- Delete of one instance cannot affect another instance.
- Inbound WhatsApp message bodies are not dispatched or persisted by this spec.
