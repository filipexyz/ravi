# Channel Presence Checks

- [ ] Presence events MUST be capability-gated per platform and instance.
- [ ] Runtime status MUST include origin session, channel, instance, chat/thread and state.
- [ ] Runtime status MUST be scoped by session and chat/thread.
- [ ] Runtime status MUST clear on terminal state or expire by TTL.
- [ ] Inbound user messages MUST NOT be used as the default runtime status anchor.
- [ ] Slack assistant status MUST use the stable Slack thread timestamp.
- [ ] A message posted mid-turn clears the platform indicator, so the post-delivery renewal MUST fire while the turn is still in flight even if the runtime sent no event in the meantime; a terminal turn MUST NOT be renewed (`src/gateway-presence-renewal.test.ts`).
- The renewal after a delivery MUST run twice, ~100 ms and ~1 s after it, so a clear that lands after the first attempt is covered; the second attempt MUST NOT fire for a turn that became terminal in between. Each clear of the indicator, and the next set with the gap since the clear (`gapMs`), MUST be logged once, not on every renewal (`src/gateway-presence-renewal.test.ts`).
