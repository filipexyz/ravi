---
id: voice
title: Voice Checks
kind: domain
domain: voice
tags:
  - voice
owners:
  - ravi-dev
status: active
normative: false
---

# Checks

- `bun test src/voice` covers the store, speech extraction and sanitizer, engines (mock, push with
  stubbed STT/TTS, live session creation and sideband handling with a fake socket, LiveKit token),
  the door (utterance → prompt, turn completion, approvals, cancel, limits) and authority.
- `bun test src/cli/commands/voice.test.ts` covers the command contract: agent turns refused,
  write brake on `approve`, digest mismatch refused, device scope.
- The SDK and OpenAPI drift checks in `bun run test` cover the generated `voice` surface.
- A voice prompt never carries `source`, always carries `deliveryBarrier: "after_response"`,
  `_cliDestination: true`, `_correlationId` (the turn id) and `_approvalSource.channel === "voice"`.
- `src/voice/door.test.ts` ends a turn queued behind two others on a provider without
  `turn.started`, never aborts another turn for a queued cancel, and frees a pending turn when its
  call ends; `src/runtime/session-trace.test.ts` ("queues a second sessions.send…") checks that each
  terminal carries only its own turn's `_correlationIds`.
- The live sideband handler never emits `session.input_audio.append` or `session.output_audio.delta`
  payloads to NATS or the event store.
- `src/voice/engines/engines.test.ts` (live sideband): appends carry `content`, never `text`; the
  provider `error` is read from `error.{code,type,message,param}`; two utterances split by a pause
  both reach the delegation, in order; speech the model already answered is not resent; a barge-in
  over a reply stays one request (with and without timestamps); `drain` publishes pending speech once.
- `src/voice/door.test.ts`: live gets sanitized context (no secret-looking tokens, paths or links
  from the screen text); ending a live call drains pending speech while the call is still `active`.
- Append chunks stay at or under 900 characters, also when a sentence ends exactly at the limit.
- Live delegation (`engines.test.ts`): everything since the previous delegation reaches it, split at
  `offset_ms` (also inside one utterance); review repro S1-S3 at any delay; a paused request the
  model acknowledged arrives whole; speech shows once (`displayText` excludes what is on screen); a
  closed sideband starts no work. `door.test.ts`: a replaced sideband's late delegation is ignored.
- Review of #1026 (`engines.test.ts`, `door.test.ts`): "E aí" answered and "para" 60 s later delegates
  only "para", and the door cancels the running turn from the last utterance; an answered "não"
  never flips a later request; speech before a pause over `REQUEST_GAP_MS` is conversation; answered
  speech is dropped from the pending parts.
- Review of #1026 @6621657: new speech while a delegation settles never erases its request (pruning
  waits for pending delegations); words kept after the offset never reopen a closed utterance; a
  sideband replaced while the transcript is published starts no turn (`door.test.ts`).
- Daily limit per profile: `door.test.ts` shows another profile's spend neither ends a call nor
  counts against its profile, and a call ends with `limit: max_daily_cost` when its own profile
  reaches the limit; `voice.test.ts` shows `calls start` refuses only the profile that spent its day.
  Both tests fail when the check reads another profile's meter.
- `when_idle` (`door.test.ts`, "when_idle delivery"): the reply is held while the person talks and
  spoken when they stop; spoken at the ceiling when the stop never comes; spoken at once with nobody
  talking, and `speak` never waits; ending the call drops the held reply and frees the session for
  the next call. The ceiling is not reached early, and a person who starts talking while the clip
  is synthesized still holds it. Mutants that skip the hold, keep waiters on "quiet", keep them on
  end, hold for every delivery, or drop the wait after synthesis each fail one of them. `voice.test.ts`: `calls activity` sends the control and
  refuses a state other than speaking or quiet.
- Configuration through the SDK (`voice.test.ts`, "configuration through the SDK"): an issued key
  without `mutate:voice:profiles.*` is refused and one with it updates; a device key is refused update
  and bind but lists profiles; STT provider, model and language are stored, `auto` and empty clear,
  an unknown provider is a usage error, a pinned provider without its key refuses `calls start`, and
  the push engine forwards provider and model; a device paired for one profile starts with it and is
  refused another; a session's bound profile is used until unbound, and deleting the profile drops
  the binding. Six mutants (issued-key path off, device accepted, device check off, session default
  off, delete keeps bindings, push drops the provider) each fail one test.
- Review of #1063 (Devin): the gateway's own candidate check lets a key holding only
  `mutate:voice:profiles.*` run create, update, delete, bind and unbind, and not `devices pair`;
  pairing with an empty `--profiles` list is a usage error, never `*`; GPT transcription models get
  `response_format: json` and Whisper keeps `verbose_json` with segments; transcription is priced by
  model, and an unknown model at its provider's highest known rate (`engines.test.ts`).
- Per-call overrides and review follow-ups (`voice.test.ts`, "per-call overrides and review
  follow-ups"): a closed profile refuses an override; an open one refuses fields it does not list and
  voices outside `allowedVoices`, and stores and applies the allowed ones; a device skips a session
  profile it was not paired for and its refusal names its profiles; a pinned Groq provider refuses
  an OpenAI model; a manager key that cannot reach the session is refused bind and unbind.
  `door.test.ts`: a person who talked longer than the ceiling still holds a new reply, and the call
  shows `listening` while it is held. Six mutants (override field check, allowed voices, device skip,
  STT pair, bind reach, listening while held) each fail one test.
- Review of #1064 (Devin): one reply gets one `when_idle` ceiling across the waits before and after
  synthesis (`door.test.ts`; resetting the deadline fails it); switching the STT provider while
  clearing the model is checked on the saved profile; the provider/model pair is a push setting and
  a push call on a mismatched profile is refused at start (`voice.test.ts`). The kit gives each
  push-to-talk press its own recorder and chunks and sends "quiet" without delaying the clip;
  `connectLive` forwards overrides; hands-free passes `ttsModel` to the worker; the start answer's
  `overrides` is optional for SDKs talking to older daemons.
- Review of #1064: a hold that reaches its ceiling with no "quiet" drops the stale "speaking", so
  the next reply is spoken at once (`door.test.ts`; keeping the signal fails it); a `language`
  override also clears the profile's `sttLanguage` (removing that fails the unit test). The kit
  sends "quiet" only after its press's "speaking" settles.
- Admission delay (`door.test.ts`): a retry, or a rejection with `retainedBy` `inbox`/`decision` or reason
  `retained_in_inbox`, for this turn's `_correlationId` gives one `VOICE_TURN_DELAYED` event (and, on `live`,
  one spoken line, none when the profile delivery is `silent`). A rejection with reason `dispatch_failed` or `invalid_bootstrap` gives none, and so does a refusal after a cancel of the turn was requested. A notice that throws leaves the wait for the terminal intact. Another turn's
  refusal, a refusal after the turn started and a refusal after hang-up give none.
- Hold ceiling (`door.test.ts`): an `active` call older than 4 hours holds nothing (removing the age condition fails it).
- Runtime hold (`door.test.ts` for the query, `bot.runtime-guards.fixture.ts` for the wiring): `push`, `live` and
  `handsfree` calls `active` hold the session's runtime; `mock`, `starting`, `ending` and `ended` calls do not.
- The voice prompt carries `_interactiveWait: true`; the call and turn ids stay in the door's own events (`door.test.ts`).
