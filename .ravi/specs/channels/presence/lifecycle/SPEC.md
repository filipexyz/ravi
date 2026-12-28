---
id: channels/presence/lifecycle
title: Presence Lifecycle
kind: feature
domain: channels
capabilities:
  - presence
  - runtime-lifecycle
tags:
  - typing
  - gateway
applies_to:
  - src/gateway.ts
owners:
  - dev
status: active
normative: true
---

# Presence Lifecycle

## Intent

Presence should show that Ravi is actively working, and it should disappear quickly when that work ends.

## Invariants

- Silent responses MUST stop presence immediately, except the silent answer of a background notice while a person's turn is kept (see below).
- Terminal runtime events MUST stop presence, except the end of a background notice while a person's turn is kept (see below). Runtime `status=idle` is terminal for presence cleanup even when a provider omits or delays `turn.complete`/`turn.completed`.
- Late stream/runtime activity MUST NOT reactivate an ended turn.
- `prompt.received` at intake MUST start/reactivate presence before pool admission and before waiting on the session dispatch tail; source and automation suppression MUST travel with the receipt.
- `dispatch.start_rejected` MUST clear the rejected input’s own presence, including immediate pool refusal. A normal turn start MAY reactivate it.
- Native presence API delivery MUST preserve start/stop order per session while allowing unrelated sessions to progress independently. It MUST NOT share a response-delivery tail.
- Low-level provider passthrough events such as `provider.raw` MUST NOT start or renew presence unless they are normalized into a semantic runtime event.
- Background automation sources, including cron prompts that route replies through a chat/session, MUST suppress `typing=true` presence while the automation is working. The target MAY still receive a final response if the automation produces one.
- The end, interruption or silent answer of a background (presence-suppressed) notice MUST NOT stop the presence of a person's turn that is running or queued, provided no notice was taken in (`prompt.received`) after that person's latest message was taken in. The kept presence MUST be bounded by a silence deadline that belongs to the running turn (armed at the first kept notice end, never pushed back by a later one, dropped when that turn ends) or by the queue deadline. When that silence deadline gives up the running turn while a person's message is queued behind it, the queued person's indicator stays, bounded by the queue deadline. A notice's message id never names a person's queued message.
- A background receipt and its `dispatch.start_rejected` MUST share a fresh `noticeReceiptId` per delivery, including when there is no target. A rejected notice never joined a batch. Its rejection MUST retire only that receipt and MUST NOT stop a running or queued person, erase another notice's eligibility to close a batch or depend on a channel message ID. A new person receipt resets batch eligibility.
- When a notice that has not been rejected was taken in after the person's latest message, a notice's end stops presence as before: it may close a batch with the person's message, and the gateway cannot tell which notice ended. This includes the end of a notice taken in before the person while a second notice waits behind the person (known limit).
- A notice's end MUST NOT remove a queued person's message or clear the queue, even under the same message id.
- Every presence sequence in `src/gateway-presence-differential.test.ts` MUST produce the listed `setStatus` requests. Rows without `changed` record the behavior that predates the notice rule; a change to presence that alters any row updates that row and says why.
- Non-final WhatsApp sends MAY renew presence after a short delay.
- Presence target matching MUST compare the physical transport target: normalized channel family, resolved Omni instance id, normalized chat JID, and thread id. Account-name targets and instance-id targets that resolve to the same Omni instance MUST be treated as the same target.
- Presence renewal MUST NOT fall back to a direct `typing=true` send when the active target is only an alias of the runtime event source.
- Presence cleanup MUST NOT send duplicate fallback pauses when the active target is only an alias of the terminal event source.
- Presence start, renew, stop, fallback, skip, and failure transitions MUST emit `ravi.presence.typing` and MUST be recorded as `presence.typing` in the session trace with `status`, `reason`, session name, and normalized target.
- Presence cleanup SHOULD await the active heartbeat stop instead of fire-and-forget cleanup when the caller is already in an async lifecycle path.

## Validation

- `bun test src/gateway-session-trace.test.ts`
- `bun test src/omni/typing-presence.test.ts`

## Known Failure Modes

- `@@SILENT@@` produces no text but leaves typing visible.
- Final outbound delivery schedules a delayed renewal.
- Runtime activity arrives after terminal state and reopens presence.
- A background notice's end stops the person's presence while the person's turn still runs (2026-12-05 11:30:17Z, session main: stopped 28 ms after it was set, then 30 s of answer with no indicator).
- Runtime/source events use an instance UUID while the active inbound heartbeat uses the account name, causing repeated presence sends for the same physical chat.
- No persisted presence trace exists, forcing operators to infer active typing from runtime events or PM2 logs.
