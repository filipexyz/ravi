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
   before it is stored: 400 for the shape or input, 403 for a path off the list.
3. A call is queued only while the installation polls (`/api/cli/installations/gateway/next`, its own `ravi login`) and
   the link is fresh (`LINK_FRESH_MS`, 60 s); otherwise 409. It is queued for the control id the installation polls with.
4. The poll, a change of control id, `off` and a member's call take one lock per installation. A control id that was
   ended by `off` or replaced by a newer one is remembered: a poll for it, even one that was waiting when control ended,
   neither creates nor renews the link and stops waiting. A member call that reads the link under the lock sees an `off`
   that committed first.
5. A queued call is delivered once, to that installation and control id. A queued call older than 120 s, or for another
   control id, ends `expired`; a delivered call not answered within 120 s, or whose control was replaced or ended, ends
   `unknown` (it may have run). Nothing goes back to the queue.
6. The installation's answer is recorded only for a call delivered to it, within the delivery deadline, in one update.
   It must keep to the read's contract at every level: `{ total, items }` where every key of every item is a field or a
   branch the read names, a scalar at a field and an object at a branch (no unknown key, even holding an empty object,
   no literal dotted key), or an error that is `{ success: false, error: { code } }`. What is stored is the validated
   answer serialized again, never the text sent: a repeated key or anything outside the checked structure is never
   stored. An answer outside the contract is stored as `502 ANSWER_REFUSED`; one over 8 MiB once escaped as `502
   ANSWER_TOO_LARGE`.
7. `off` (`/api/cli/installations/gateway/off`, best effort from the installation) removes the link, remembers the
   control id as ended, expires its queued calls and ends its delivered calls `unknown`, in one transaction; a newer
   control is not touched. Without that notice the link ages out within 60 s and a call queued meanwhile ends `expired`.
8. A member reads a call only under the installation in the URL, and only a call it queued. The states it sees are
   `pending` (queued or delivered), `answered`, `expired` and `unknown`. The POST waits up to 25 s for the answer and
   otherwise returns 202 with the call id.

## Not part of this contract

- A screen for the member (the next slice).
- Retention of answered calls: rows are kept; a retention rule is a follow-up.
- A ceiling on pending calls per installation, and pacing of the installation's poll.
