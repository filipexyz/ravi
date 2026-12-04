---
id: pages/comment-follow
title: "Page comment wake rationale"
kind: capability
domain: pages
capability: comment-follow
status: active
---

# Why page comments wake through triggers

## Problem

A shipped page can receive comments in Console. The creator agent should hear about them without a new channel, a sync-ledger subscriber, or a second messaging product. Fanout and history stay in Console. OSS only needs a durable binding from the page to the agent that shipped it.

## Design

This follows bug follow and gh-follow:

- Console delivers `page.comment.created` on the Agent Inbox, not the sync ledger. The sync path never publishes to NATS.
- `publishInboxNatsEvents` already turns `watch.*` inbox items into `ravi.watch.<connector>.<event>`. Page comments do not use the `watch.` prefix, so the inbox bridge special-cases `page.comment.created` and `page.comment.resolved` onto `ravi.watch.console.page.comment.created` and `ravi.watch.console.page.comment.resolved`.
- `pages ship` creates or reuses `page-comment:<siteId>:<routePath>` filtered to that site and route. A project has one host and pages are its routes, so a per-site trigger handed every route to the first session that shipped anything; the per-route trigger follows "the pages this session published". Site ids stay stable across re-ships. The publish response id wins over the slug.
- The session never goes to Console. A session name can carry a phone number and is not unique across machines, while the daemon already knows which session shipped which route. Console only needs the publishing installation, which it records on the artifact version and uses to target the inbox item.
- The trigger row is the durable creator binding. v0 does not add another table.

## Caveats

- **Gone creator.** `getAgent` returning null used to fall back to `/tmp/ravi-<id>` and could open a phantom session. Those triggers now stay `unbound_agent` and do not fire. Recreating an agent with the same id does not revive the subscription until the next trigger refresh.
- **Duplicate ship.** A second ship of a route reuses its trigger. When another session shipped it, the trigger moves there: the latest publisher answers for the route. Another installation shipping the route takes the Console event with it.
- **Cooldown.** 0. A cooldown dropped every comment after the first in a burst.
- **Comment from the creator.** The operator's own comments still wake the session: that is how they ask it for a change. Console owns fanout.
- **Anchors.** Comment anchors are not part of the filter. They are part of the notice since 04/12/2026: a notice with only the comment text left the agent guessing what "baixa prioridade" referred to (Tars, Prisma AI Commerce page), although Console already sent `payload.target`.
- **Resolved.** The inbox subject is reserved. Ship does not arm it.
- **Missing creator.** A ship from a CLI session with no agent id records `missing_creator` and does not guess the default agent.
- **Project slug.** An explicit `--project slug` is not a `projectId`. The filter includes `projectId` only when Console or scope returns an id.
- **Page URL.** The catalog template reads `payload.url`. Newer Console emits put the URL there. Older emits only put it in inbox `links` (`Page`, otherwise the first http(s) link, otherwise `Console`). The watch remap fills `payload.url` from those links when the payload field is missing or blank, and leaves a present URL unchanged.

## Rejected

- A new comment channel or local comment ledger. Console already stores the thread.
- Listening on `ravi.console.inbox.item` for every inbox event. That wakes on unrelated deliveries.
- Subscribing to the raw event type `page.comment.created` with no publisher. Triggers only fire on the NATS subject the inbox bridge publishes.
