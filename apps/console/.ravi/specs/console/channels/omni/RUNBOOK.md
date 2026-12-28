---
id: console/channels/omni
title: "Omni WhatsApp Channel Control Runbook"
kind: feature
domain: console
capability: channels
feature: omni
tags:
  - channels
  - omni
  - runbook
owners:
  - ravi-console
status: draft
normative: false
---

# Omni WhatsApp Channel Control Runbook

## Prepare Omni Host

1. Run Omni on the VM with a stable database and persistent WhatsApp session
   storage.
2. Set `OMNI_API_KEY` before first boot when possible, so the primary key is
   deterministic and captured securely.
3. Keep Omni REST on `/api/v2`.
4. Expose Omni to channel-control through Cloudflare Tunnel, Cloudflare Access,
   VPN, or another protected ingress.
5. Do not depend on browser CORS for Omni access.
6. Protect Omni docs/OpenAPI/admin diagnostics from public production traffic.

## Configure Channel-Control Worker

Bind the Console database to the Worker as `RAVI_CONSOLE_DB` (a Hyperdrive
binding; the Worker reads its `connectionString` on every request and fails
without it), then set Worker secrets/config:

```text
RAVI_CHANNELS_ROOT_WRAP_KEY_BASE64
RAVI_CHANNELS_VERCEL_HMAC_KEY_CURRENT
RAVI_CHANNELS_VERCEL_HMAC_KEY_CURRENT_ID
RAVI_CHANNELS_VERCEL_HMAC_KEY_PREVIOUS
RAVI_CHANNELS_VERCEL_HMAC_KEY_PREVIOUS_ID
RAVI_CHANNELS_OMNI_BASE_URL
RAVI_CHANNELS_OMNI_SERVICE_API_KEY
RAVI_CHANNELS_OMNI_ACCESS_CLIENT_ID
RAVI_CHANNELS_OMNI_ACCESS_CLIENT_SECRET
```

Use Access client credentials only when protected ingress requires them.

## Configure Vercel

Set only the Worker HMAC/client config. The Console client signs with the
current pair alone; the previous pair belongs on the Worker, which accepts both
while a rotation is in progress:

```text
RAVI_CHANNELS_CONTROL_URL
RAVI_CHANNELS_VERCEL_HMAC_KEY_CURRENT
RAVI_CHANNELS_VERCEL_HMAC_KEY_CURRENT_ID
```

Do not set Omni service or per-instance keys in Vercel.

## Smoke Test

1. Check channel host health through Console, not directly from the browser to
   Omni.
2. Create a WhatsApp channel instance for a test organization.
3. Confirm Omni created a `whatsapp-baileys` instance.
4. Confirm channel-control created one per-instance Omni API key with only the
   expected `instanceIds`.
5. Request QR and scan with a test WhatsApp account.
6. Poll status until Console shows `connected`.
7. Rotate the per-instance key.
8. Confirm old key prefix can no longer operate if revocation is supported.
9. Disable the instance and confirm Console blocks operations.
10. Delete the instance and confirm no unrelated Omni instance is affected.

## Failure Handling

- `channel_host_unavailable`: check tunnel/access, Omni process, API port, and
  Worker secret config.
- `channel_qr_unavailable`: check Omni instance status and whether a new QR must
  be forced through connect.
- `channel_key_rotation_failed`: keep instance degraded, do not delete current
  working key automatically, and notify operator.
- `channel_operation_conflict`: check if a previous operation is still in
  progress through idempotency records or Omni status.

## Rotation

Rotate in this order:

1. HMAC previous/current pair.
2. Omni per-instance keys.
3. Omni service key.
4. Root wrap key rewrap job.

Emergency service key rotation requires temporarily using the old service key or
Omni CLI/operator access to mint a replacement, then updating only
channel-control Secrets Store.
