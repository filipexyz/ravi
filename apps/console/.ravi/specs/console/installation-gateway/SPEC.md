---
id: console/installation-gateway
title: "Console side of Console control (queue, installation poll, member call)"
kind: capability
domain: console
capability: installation-gateway
tags:
  - console
  - installations
  - gateway
  - console-control
owners:
  - ravi-console
status: draft
normative: true
applies_to:
  - apps/console/src/server/console/installation-gateway.ts
  - apps/console/src/server/console/installation-gateway-reads.json
  - apps/console/src/app/api/cli/installations/gateway/next/route.ts
  - apps/console/src/app/api/cli/installations/gateway/answer/route.ts
  - apps/console/src/app/api/cli/installations/gateway/off/route.ts
  - apps/console/src/app/api/cli/installations/gateway/state/route.ts
  - apps/console/src/app/api/cli/installations/gateway/activate/route.ts
  - apps/console/src/server/console/installation-gateway-http.ts
  - apps/console/src/app/api/console/installations/[id]/gateway/route.ts
  - apps/console/drizzle/0082_installation_gateway_relay.sql
---

# Console side of Console control

## Intent

The installation side (`cloud/console-control` in the Ravi repo) relays read calls from the Console to the installation's
own gateway while its owner has turned control on. This side holds the queue between a Console member and that relay.
The Console keeps no installation key and decides nothing on the installation: the installation refuses what its owner
did not delegate.

## Rules

1. A member may queue a call for an installation only with the action `organization.installations.control`. Only the
   system owner role has it by default; an owner can grant it to other roles. The member route needs a Console session,
   an active membership, a same-origin POST, and an active installation of the member's organization.
2. A call is a POST to one of the reads in `installation-gateway-reads.json`, a copy of the installation's
   `CONSOLE_CONTROL_READS` checked equal by a test. Its body is a JSON object of that read's `input` keys only (a string
   of at most 200 characters, a number or a boolean), at most 64 KiB, with no query string. Anything else is refused
   before it is stored: 400 for the shape or input, 403 for a path off the list. Every gateway route counts the request
   body's bytes as they arrive and answers 413 as soon as the count passes its cap (420 KiB for a member's call, 1 KiB
   for activate and off, the answer envelope for an answer), without reading the rest.
3. The Console owns the order of control generations, one row per installation (`installation_gateway_state`). `on`
   reads the current generation (`/gateway/state`, 0 when never activated) and activates the next one
   (`/gateway/activate`, its own `ravi login`) by compare-and-set: from `expected` g0 to g0+1 for its control id. The same
   request repeated after it succeeded returns the same generation and changes nothing, while that control is still
   active; once an `off` ended it, the repeat is `409 CONTROL_SUPERSEDED`. Anything else (another
   activation won, or the expectation is stale) is `409 CONTROL_SUPERSEDED` and writes nothing; the Console never applies
   an activation with an expectation it did not receive. Activation ends the calls of earlier generations (queued
   `expired`, delivered `unknown`). One winner per expectation: two activations from different expectations may both
   succeed in turn, and the later one is the active generation. The sequence stops before 2^53 - 1.
4. A poll (`/gateway/next`) names the control id and the generation it holds. It is served only when that pair is the
   active one: the link is renewed and the oldest queued call of that generation is delivered. An older generation, or
   the same one already ended, gets `410 CONTROL_ENDED` and nothing is written. A generation never activated, or the
   current one under another control id, gets 409 and nothing is written. A poll never creates or changes a generation.
   `generation` must appear once, in canonical decimal, as a positive safe integer; anything else is 400 before any
   write.
5. A call is queued only for the active generation, only after it polled (activation leaves `last_poll_at` empty, so a
   generation whose relay never appeared admits nothing), and only within `LINK_FRESH_MS` (60 s, inclusive) of its last
   accepted poll; otherwise 409. Every write of an installation's state and calls (activation, poll, `off`, answer, a
   member's call and the expiry done while reading a call) takes one lock per installation, keyed by its canonical UUID,
   so any spelling of the id waits on the same lock; instants compared after that lock are read from the database clock.
   A queued call is delivered once. A queued call older than 120 s ends `expired` (at exactly 120 s it is still queued); a delivered call not
   answered within 120 s, or whose generation was replaced or ended, ends `unknown` (it may have run). Nothing goes back
   to the queue.
6. The installation's answer is recorded only for a call delivered to it, of the active generation, within the delivery
   deadline, under the installation's lock (an `off` or activation that ended the call wins either way).
   It must keep to the read's contract at every level: `{ total, items }` where every key of every item is a field or a
   branch the read names, a scalar at a field and an object at a branch (no unknown key, even holding an empty object,
   no literal dotted key), or an error that is `{ success: false, error: { code } }`. What is stored is the validated
   answer serialized again, never the text sent: a repeated key or anything outside the checked structure is never
   stored. An answer outside the contract is stored as `502 ANSWER_REFUSED`; one over 8 MiB once escaped as `502
   ANSWER_TOO_LARGE`.
7. `off` (`/api/cli/installations/gateway/off`, best effort from the installation) names the exact generation and
   control id it ended. When that pair is active, the generation ends now (no more calls admitted, queued calls
   `expired`, delivered ones `unknown`), in one transaction. An older generation, or the same one already ended, changes
   nothing (204). A newer generation, or the current one under another control id, is 409 and writes nothing: `off`
   never ends a generation the caller does not hold. Without the notice, the generation admits nothing 60 s after its
   last poll and a call queued meanwhile ends `expired`.
8. A member reads a call only under the installation in the URL, and only a call it queued. The states it sees are
   `pending` (queued or delivered), `answered`, `expired` and `unknown`. The POST waits up to 25 s for the answer and
   otherwise returns 202 with the call id.

## Not part of this contract

- A screen for the member (the next slice).
- Retention of answered calls: rows are kept; a retention rule is a follow-up.
- A ceiling on pending calls per installation, and pacing of the installation's poll.
- Reuse of a control id across generations: the identity of an activation is (installation, generation, control id);
  each `on` issues a new control id, and a repeat of an activation must not change its expectation.
- Repeated JSON keys in `activate` and `off` bodies follow the parse (the last one wins); the poll's query parameters
  must appear once.
- What a session or installation touch does when the CLI authenticates: "writes nothing" above is about the gateway
  tables.
