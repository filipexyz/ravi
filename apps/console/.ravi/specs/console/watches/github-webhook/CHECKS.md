---
id: console/watches/github-webhook
title: "Console GitHub Watch Webhook Checks"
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

# Console GitHub Watch Webhook Checks

- Invalid `X-Hub-Signature-256` is rejected before `JSON.parse`.
- Missing webhook secret returns a coarse unhealthy error.
- Duplicate `X-GitHub-Delivery` returns 2xx and creates no new inbox items.
- `ping` returns 2xx and records ignored delivery metadata.
- Push webhooks map to `watch.github.push.branch`,
  `watch.github.push.default_branch`, or `watch.github.push.tag`.
- PR `closed + merged=true` maps to `watch.github.pull_request.merged`.
- PR `closed + merged=false` maps to `watch.github.pull_request.closed`.
- Matching requires active watch, matching installation, matching repository,
  and subscribed normalized event type.
- Watch inbox item links are emitted as a top-level array.
- Inbox payload does not contain raw provider body, signature, token, patch, or
  diff fields.
