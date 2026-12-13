# Channels Checks

- [ ] Native adapters MUST route inbound events only when a Ravi channel
      instance/account is explicit.
- [ ] Missing route account MUST NOT fall back to cross-account route matching.
- [ ] Provider ids MUST be stored as provenance and MUST NOT replace Ravi chat,
      thread, actor, route or session ids in product-facing contracts.
- [ ] Channel credentials MUST be resolved through the credential broker/manager
      unless an explicit local smoke-test fallback is enabled.
- [ ] Env vars MUST NOT introduce persistent channel identity, connection
      identity or instance ownership.
- [ ] Feature code SHOULD depend on normalized Ravi channel concepts before raw
      provider payloads.

## Native WhatsApp full loop

- [ ] The fake server MUST preserve a JSON line across arbitrary TCP reads.
      Split a request before, within and after two-, three- and four-byte UTF-8
      characters. Each split must record the same text as an unsplit request.
      Decoding reads independently can turn one two-byte character into two
      replacement characters, adding four bytes (`thread-return.test.ts`).

- [ ] Wait for each condition where it becomes observable. The fake server's
      `sentTo` records acceptance before the host receives a reply. It cannot
      prove that the consumer wrote its receipt or removed a staged file.
      Check the receipt for that close, the media directory for cleanup and
      the agent for prompt arrival. Server waiters wake only on server traffic
      (`src/whatsapp-native-loop/full-loop.test.ts` and `thread-return.test.ts`).
