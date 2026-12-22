# ravi-whatsapp-sidecar

Go process that connects one WhatsApp number through [whatsmeow](https://github.com/tulir/whatsmeow) and talks to the
Ravi channel runner over stdin/stdout. It is slice 1b of the native WhatsApp channel (design:
`research/2026-11-30-desenho-canal-whatsapp-nativo.md` in the main workspace). The TypeScript driver that starts it is a
separate slice; nothing here opens a port.

License note: the built binary links GPL-3.0 code, see `THIRD_PARTY_NOTICES.md` before shipping it.

## Protocol

`ravi.whatsapp.transport` v1, JSON Lines. The contract is
[`src/channels/whatsapp/protocol/transport.v1.schema.json`](../../src/channels/whatsapp/protocol/transport.v1.schema.json);
golden frames live next to it in `golden/`.

- One frame per line, UTF-8, at most 8 MiB. Media moves by file path, never inline.
- The sidecar speaks first with `hello` (versions it supports); the host answers `hello` with the version it picked.
  A mismatch gets a `fatal` frame and exit code 78.
- Host to sidecar: `req` (id, op, args) and `ack`. Sidecar to host: `res`, `evt`, `fatal`.
- Events with `ack: true` (message, reaction, edit, revoke, undecryptable) wait for the host's `ack`:
  - `accepted`: the host durably took the event. The sidecar acknowledges the stanza to WhatsApp.
  - `rejected`: the host refuses the event for good (policy, blocked sender). The sidecar still acknowledges the stanza,
    without delivering anything, so WhatsApp stops redelivering it and the decrypted plaintext leaves `device.db`.
  - `retry`, no ack within `--ack-timeout`, or a shutdown: the stanza stays unacknowledged and WhatsApp redelivers it.
  Redelivery keeps the same `key` and gets a new `eventId`: the host deduplicates on `key`.
- Ordering: requests that change a chat (`sendText`, `sendMedia`, `sendReaction`, `editMessage`, `deleteMessage`)
  run one at a time per chat, in the order the sidecar read them, so a reply split in parts leaves in order. Responses of
  different chats may interleave, and `setTyping` and `markRead` are not held behind sends. The host does not have to
  wait for a `res` before sending the next request to the same chat.
- Backpressure: each chat queue holds at most 256 requests behind the running one (`x-ravi.maxQueuedPerChat`). The host
  must keep at most 256 ordered requests per chat unanswered (no `res` yet); the order guarantee holds under that window.
  If it breaks it, the extra request is answered `rate_limited` (retryable) at once and never runs, and the chat stays
  refused (every further request for it gets `rate_limited` too) until its queue has drained, so requests the host had
  already written behind the refused one are refused too while the queue drains. That is only a partial barrier: a
  request the host wrote before it saw the refusal, but that the sidecar reads after the queue drained, is accepted and
  can run before the refused one is resent. Order therefore depends on the host never going past the window, which only
  the host can enforce. After the first `rate_limited` the host stops
  sending to that chat, waits for the `res` of everything it still has outstanding there, then resends the refused
  requests one at a time in their original order: the next one goes out only after the `res` of the previous one, and a
  resend answered `rate_limited` again is repeated after a wait, before moving on. A pipelined resend can run a later
  request ahead of an earlier one: the first is refused just before the queue drains and the second accepted just
  after. The last `res` of a chat goes out only after its queue counts as drained, so a resend made right after it is
  accepted; a request written after the queue drained is
  accepted normally.
- Chat ids: the host sends the normalized chat id. The sidecar only drops a device suffix (`:12`) to pick the queue; it
  does not unify the LID and phone-number forms of one user, because they are different JIDs.
- A pairing code can be typed on the phone until `expiresAt` in the `pairing.code` event, about 160 s: whatsmeow closes
  the pairing websocket after its QR codes run out (60 s plus 5 x 20 s). A failed `pair` returns the instance to
  `disconnected`, and so does a QR or code window that runs out (the instance is not paired, so it does not go to
  `reconnecting`).
- Implemented now: `connect`, `pair` (qr and code), `logout`, `status`, `sendText`, `setTyping`, `markRead`,
  `groupInfo`, `sendReaction`, `editMessage`, `deleteMessage`, `sendMedia`, `downloadMedia`, `groupAdmin`, and the events `connection`, `pairing.*`, `message`, `receipt`, `presence`, `reaction`, `edit`,
  `revoke`, `group_update`, `undecryptable`. That is every operation of protocol v1; a request for one the schema does not define is `invalid_args`.
- `groupInfo` answers the subject, the description, the addressing mode (`lid` or `pn`) and every participant with
  its JID, LID and phone number when WhatsApp or the device's LID store knows them (device suffixes dropped), and
  `admin` / `superAdmin`. A group that does not exist or that this account is not in is `invalid_args`, not retryable.
- `sendReaction`, `editMessage` and `deleteMessage` are chat-ordered like `sendText`. The schema gives them no
  `clientId`, so idempotence is by nature: the same emoji sets the same reaction (an empty `emoji` removes it, and a
  missing one is `invalid_args`), the same edit text leaves the same text, and revoking twice is revoking once. A
  reaction to a message that is not ours needs `sender` (the author of the target message), otherwise the key says it
  is from this account; in a group `sender` is the participant JID. `editMessage` edits only our own messages: this
  process remembers when it sent each one for an hour and refuses an edit past WhatsApp's 20 minute window with
  `invalid_args` (not retryable); a message it did not send is left to WhatsApp to judge. `deleteMessage` revokes for
  everyone (an admin deleting someone else's message in a group names the author in `sender`); `forEveryone: false`
  ("delete for me") answers `unsupported`, because whatsmeow has no builder for it at the pinned version.
- Media moves by file path. `sendMedia` streams the file at `path` into the upload (the file is never held whole in
  memory; the upload scratch file lives in `--media-dir` when it is set, mode 0600, and is removed afterwards) and sends
  it as an image, video, audio, voice note (`voice`: audio with PTT and an Opus mime), document (`fileName` is also the
  title) or sticker. The sidecar caps the size per kind (image 16 MiB, video 64 MiB, audio and voice 16 MiB, document
  100 MiB, sticker 1 MiB), refuses anything that is not a regular, non-empty file, refuses a caption on audio, voice and
  sticker, and fails (does not truncate) a file that grows past its cap during the upload. `quotedId` travels as a
  reference only. A `clientId` makes it idempotent for an hour, like `sendText`.
- `downloadMedia` takes the `mediaRef` of a `message` event (the opaque, base64url serialized media part) and writes
  the file to `destPath` in a stream, through `destPath.part`, renamed only after WhatsApp's hashes passed and the
  length matches what WhatsApp declared. It never overwrites an existing file, creates the parent directory 0700, and
  refuses media over 100 MiB. Media WhatsApp no longer has (403, 404, 410) or that fails its hash is `internal` and not
  retryable; a network failure is `internal` and retryable.
- `groupAdmin` does what the schema lists and nothing else: `create`, `add`, `remove`, `promote`, `demote`, `invite`
  (returns the current link and never resets it), `join` (a bare code or the whole `chat.whatsapp.com` link),
  `leave`, `rename`, `setDescription` (an empty description removes it) and `setSettings` (`announce`, `locked`,
  `memberAddMode`, applied in that order, stopping at the first one WhatsApp refuses). A field that does not belong to
  the action is `invalid_args`. Not being an admin, not being in the group and a dead invite link are `invalid_args`,
  not retryable. For `add`, `remove`, `promote` and `demote` WhatsApp answers per participant: if any is refused (a
  privacy setting, already a member) the request fails with `invalid_args` naming how many, with masked JIDs, and the
  others may have been applied; `group_update` events say which. `groupAdmin` is not chat-ordered.
- `--media-dir <dir>` (optional, the runner should pass the instance's media directory, mode 0700) is the only place
  `sendMedia` reads from and `downloadMedia` writes to; paths are checked after resolving symlinks, so a link cannot
  point out of it. Without the flag there is no restriction, which only tests use.
- `group_update` (no ack: the host may miss one and re-read `groupInfo`) carries one `change` per event, in this order
  when several happen at once: `participants_added`, `participants_removed`, `participants_promoted`,
  `participants_demoted`, `subject` (`value` is the new subject), `description` (`value` is the new text, empty when it
  was removed) and `settings` (`value` is `announce:true|false` or `locked:true|false`). Being added to a group is
  `participants_added` for the account itself; creating one is `created`. `actor` is whoever made the change when
  WhatsApp says so.
- `sendText` with a `clientId` is idempotent for an hour: a host retry after a timeout does not send twice.

Credentials: the `device.db` (Signal keys) is created with mode 0600 at the path given by `--device-db`, and the QR
code and pairing code only ever appear in protocol events. Logs go to stderr, never carry message text, and mask JIDs.

## Run

```bash
ravi-whatsapp-sidecar --device-db <state-dir>/channels/whatsapp/<instance>/device.db   # the runner does this
ravi-whatsapp-sidecar --selftest   # scripted conversation against a fake transport; no network, no number
ravi-whatsapp-sidecar --version
```

One process per device database: the sidecar takes an exclusive `flock` on `device.lock`, next to `device.db`, before it opens the database. A second sidecar on the same account logs `device_locked` and exits with code 75 (EX_TEMPFAIL); the host treats that as a permanent failure named `device_locked` (two runners for one account), not as a crash to restart. A killed process frees the lock.

## Develop

```bash
cd sidecars/whatsapp
go vet ./... && go test -race ./...      # golden frames are validated against the JSON Schema
scripts/build-whatsapp-sidecar.sh --host # from the repo root: builds dist/sidecars/whatsapp/<os>-<arch>/
```

Go 1.26 or newer (whatsmeow's floor). The build is `CGO_ENABLED=0` (modernc sqlite), so every release target builds on
one machine.

## What reading whatsmeow proves, and what only a real number proves

Read at `go.mau.fi/whatsmeow` `v0.0.0-20261130145216-f669d7f55764`.

Proved by reading the code:

1. **LID and phone number.** `MessageSource.SenderAlt` is filled from the stanza attributes `participant_pn` or
   `participant_lid` (groups) and `sender_pn` or `sender_lid` (DMs), and `AddressingMode` says which side is primary.
   For a PN sender without an alt, whatsmeow looks the LID up in its store. The LID store is fed by user lookups and by
   every message that carries an alt. The sidecar fills `pn` and `lid` from `SenderAlt` first and from the store
   (`GetPNForLID`, `GetLIDForPN`) second, and leaves a field out when neither knows it.
2. **Ack after the handler.** With `Client.SynchronousAck = true` the stanza ack is sent only after every event handler
   returned, and a handler registered with `AddEventHandlerWithSuccessStatus` that returns `false` makes whatsmeow return
   without acking, so the server redelivers. With `EnableDecryptedEventBuffer = true` the decrypted plaintext is kept
   until a handler succeeds, so the redelivery is dispatched again instead of failing on a Signal ratchet that already
   moved. The sidecar holds the handler until the host acks (a `rejected` ack counts as handled, see above). Caveat: whatsmeow handles stanzas one after another, so a
   host that never acks stalls inbound traffic for up to `--ack-timeout` per message.
3. **Undecryptable.** `events.UndecryptableMessage` is dispatched when decryption fails (`IsUnavailable` when the sender
   device sent no ciphertext at all). The sidecar counts it (last hour and total) and reports the counters in
   `status` and in every `undecryptable` event, which is what the decrypt-failure alert needs.

Only a real number proves (checklist for the final test):

1. Pairing by QR and by code works, and a pairing code typed within its ~160 s window is accepted (by code, the sidecar waits for the first QR item before `PairPhone`, as whatsmeow documents), and a killed process reconnects from `device.db` without pairing again.
2. A DM in and a reply out, with the reply arriving once.
3. In a group addressed by LID, WhatsApp really attaches `participant_pn`: the `pn` of the sender arrives, or the LID
   store learns it. If a group hides phone numbers, the host must resolve them from `groupInfo` participants.
4. Killing the host between `evt` and `ack`: WhatsApp redelivers and the host sees the same `key` again.
5. Memory per connected number, and that a second linked device on the same number (shadow mode) does not disturb the
   Omni session.
6. Undecryptable messages show up as `undecryptable` events in a real failure, not only in the fake.
