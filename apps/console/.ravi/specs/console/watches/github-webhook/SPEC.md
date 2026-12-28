---
id: console/watches/github-webhook
title: "Console GitHub Watch Webhook"
kind: feature
domain: console
capability: watches
feature: github-webhook
tags:
  - watches
  - github
  - webhook
  - inbox
owners:
  - ravi-console
status: draft
normative: true
---

# Console GitHub Watch Webhook

## Intent

The GitHub watch webhook receives events from the Ravi GitHub App, validates the
provider signature, matches active Console watches, and creates safe Agent Inbox
items for local Ravi delivery.

## Endpoint

Console SHOULD expose:

```text
POST /api/internal/watches/github/webhook
```

The endpoint MUST be unauthenticated at the WorkOS boundary and MUST authorize
requests only through GitHub webhook signature verification.

The webhook secret MUST come from `RAVI_GITHUB_WEBHOOK_SECRET` or
`GITHUB_WEBHOOK_SECRET`.

## Signature Verification

The endpoint MUST:

1. Read the raw request body before JSON parsing.
2. Require `X-Hub-Signature-256`.
3. Compute `sha256=<hmac>` over the raw body bytes with the configured webhook
   secret.
4. Compare expected and received signatures with constant-time comparison.
5. Reject missing/invalid signatures before parsing or storing payloads.

## Dedupe

The endpoint MUST use `X-GitHub-Delivery` as the provider delivery id.

Console MUST dedupe raw provider deliveries by:

```text
provider = github
provider_installation_id
provider_delivery_id
```

Duplicate deliveries MUST return 2xx and MUST NOT create new inbox items.

Inbox item dedupe MUST include the matched watch id and normalized event type:

```text
watch:<watch_id>:github:<delivery_id>:<event_type>
```

This allows one GitHub webhook to match multiple active watches safely.

## Matching

After signature validation and JSON parsing, Console MUST derive:

- provider event type from `X-GitHub-Event`;
- provider action from `payload.action` when present;
- GitHub App installation id from `payload.installation.id`;
- repository id from `payload.repository.id`;
- repository full name from `payload.repository.full_name`.

Console MUST match only active `console_watches` where:

- `provider = github`;
- `placement = console`;
- `provider_installation_id` equals the webhook installation id;
- repository id or repository full name matches the watch resource;
- `event_types_json` contains the normalized `watch.github.*` event type.

## Normalization

Supported normalized event types:

- `watch.github.push.branch`
- `watch.github.push.default_branch`
- `watch.github.push.tag`
- `watch.github.pull_request.opened`
- `watch.github.pull_request.closed`
- `watch.github.pull_request.merged`
- `watch.github.pull_request.reopened`
- `watch.github.issue.opened`
- `watch.github.issue.closed`
- `watch.github.workflow_run.completed`

For pull requests, `action = closed` with `pull_request.merged = true` MUST map
to `watch.github.pull_request.merged`, not routine closed.

For pushes, `refs/tags/*` MUST map to `watch.github.push.tag`, default-branch
`refs/heads/*` MUST map to `watch.github.push.default_branch`, and other branch
pushes MUST map to `watch.github.push.branch`.

Unsupported GitHub events or actions MUST be recorded as ignored delivery
metadata and MUST NOT create inbox items.

## Inbox Item

Matched watches MUST create Agent Inbox items with:

```text
event_type = watch.<provider>.<event>
category = source_control
sensitivity = metadata
source_type = github_webhook
target_type = github_repository
```

The payload MUST include:

- `watch.id`, `watch.provider`, `watch.placement`, `watch.resourceRef`;
- safe GitHub provenance: provider event type, action, delivery id,
  installation id, repository id, repository full name, request id;
- safe normalized event fields.

GitHub watch inbox item `links` SHOULD be a top-level array such as
`[{ "label": "GitHub", "provider": "github", "url": "https://github.com/..." }]`
so local bridges can copy it directly to `WatchEvent.links`.

The payload MUST NOT include raw webhook bodies, raw headers, signature headers,
GitHub tokens, app private keys, patches, diffs, raw file contents, or provider
secrets.

## Status And Audit

The endpoint SHOULD update:

- `provider_webhook_deliveries.status`;
- `matched_watch_ids_json`;
- `inbox_item_ids_json`;
- `processed_at`;
- watch `last_event_at`, `last_delivery_at`, and `last_error_code`.

Console SHOULD audit watch-created inbox delivery through inbox item and
webhook delivery metadata. Detailed provider failures MUST remain in secure
operator diagnostics.

## Acceptance Criteria

- Missing or invalid signature is rejected before JSON parsing.
- Duplicate `X-GitHub-Delivery` does not create duplicate inbox items.
- `ping` and unsupported events return 2xx without creating inbox items.
- A matching active watch creates exactly one safe inbox item.
- One webhook can create one inbox item per matching watch.
- Created inbox items advance the Agent Inbox watermark for local delivery.
