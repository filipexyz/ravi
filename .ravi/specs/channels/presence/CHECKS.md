# Channel Presence Checks

- [ ] Presence events MUST be capability-gated per platform and instance.
- [ ] Runtime status MUST include origin session, channel, instance, chat/thread and state.
- [ ] Runtime status MUST be scoped by session and chat/thread.
- [ ] Runtime status MUST clear on terminal state or expire by TTL.
- [ ] Inbound user messages MUST NOT be used as the default runtime status anchor.
- [ ] Slack assistant status MUST use the stable Slack thread timestamp.
- [ ] A message posted mid-turn clears the platform indicator, so the post-delivery renewal MUST fire while the turn is still in flight even if the runtime sent no event in the meantime; a terminal turn MUST NOT be renewed (`src/gateway-presence-renewal.test.ts`).
- The renewal after a delivery MUST run twice, ~100 ms and ~1 s after it, so a clear that lands after the first attempt is covered; the second attempt MUST NOT fire for a turn that became terminal in between. Each clear of the indicator, and the next set with the gap since the clear (`gapMs`), MUST be logged once, not on every renewal (`src/gateway-presence-renewal.test.ts`).
- [ ] An active request the channel cannot show (`canShow(target) === false`), on the same chat as the shown anchor, MUST NOT clear or replace it, and the stop MUST still clear it (`src/channels/presence-consumer.test.ts`; the real Slack stack in `src/channels/slack/socket-mode.test.ts`, "an anchorless renew through the real Slack stack never clears the status under the owner's message").
- [ ] Each clear MUST reach the adapter of the target being cleared; the table in `src/channels/presence-consumer-differential.test.ts` (Slack → WhatsApp, two Slack installations, anchorless renew in another chat) MUST match, with `dev` output for the rows not marked `changed`.
- [ ] When no adapter serves the new target (an installation that failed to start, a channel without presence), the shown indicator MUST still be cleared by its own adapter and dropped from the active state (table rows "missing adapter").
- [ ] At a stop, every other anchor the session lit MUST be cleared once more on its own adapter, except on a chat where another session holds an active indicator; one refused clear MUST NOT leave anything lit, and the first session's stop MUST NOT turn off what a second session lit on that message or thread (`src/channels/presence-consumer-combinatorial.test.ts`, 560 combinations; table rows "clear refused").
