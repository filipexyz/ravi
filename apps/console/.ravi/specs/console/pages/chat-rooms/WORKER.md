# Page chat rooms: the Pages Worker side

Companion to `SPEC.md` in this folder (owned by the core). This file states what
the Pages Worker (`workers/pages/src/chat-room.ts`, `chat-panel.ts`, the chat
parts of `index.ts`, `wrangler.pages.toml`) MUST do. The Console tables are the
record; the Worker keeps no message.

## Routes

All under the reserved prefix (`/_ravi/`). JSON answers are `private, no-store`
with `x-request-id`; errors are `{ error: code }` with the contract's codes.

| Route | Method | Rule |
| --- | --- | --- |
| `/_ravi/chat?path&kind&mode` | GET, HEAD | Panel shell (below). `path` is kept on the site and out of the reserved prefix, without query or hash; `kind` is `shared` unless `private`; `mode` is `panel` unless `page`. |
| `/_ravi/chat/socket?roomId&path&kind` | GET + `Upgrade: websocket` | `Origin` MUST be present and same-origin, else 403 `chat_forbidden`; the Pages session cookie MUST be present, else 401 `chat_session_required`; no upgrade is 426. The Worker calls Console `rooms/open` with `{host, path, pagesSession, kind}` and refuses (403) unless the returned `room.id` equals `roomId`. A Console refusal passes through with its status. Only then the upgrade goes to the Durable Object `idFromName(room.id)` with the Console's viewer `{userId, displayName, role}`. |
| `/_ravi/chat/open\|send\|list\|delete\|read\|confirm\|widgets` | POST | Same-origin (403) and cookie session (401) first. Body at most 32 KiB, checked on `content-length` and while reading (413). Only the contract's fields for that endpoint are forwarded (`open`: `path`, `kind`, normalized as above); `host` and `pagesSession` are always set by the Worker, from the request host and the cookie, never from the body. The Console's status and body pass through. `open` is a Worker-side addition to the contract list: the panel needs the room payload before it opens the socket. |
| `/_ravi/chat/internal/rooms/<roomId>/events` | POST | Console -> Worker. `authorization: Bearer RAVI_PAGES_CONTROL_TOKEN`, compared in constant time (401). `roomId` matches `[A-Za-z0-9_-]{1,128}` (400). Body at most 512 KiB, `{events: RoomEvent[]}` with 1-200 events of the five contract types, else 400 for the whole post. Forwarded to the room's Durable Object. |

Console endpoints are `RAVI_PAGES_CHAT_ROOMS_PATH` (default
`/api/internal/pages/chat/rooms`) + `/open`, `/messages/send`, `/messages/list`,
`/messages/delete`, `/read`, `/confirm`, `/widgets`, with the control token.

### Isolated chat origin (K10)

When `RAVI_PAGES_CHAT_ORIGIN` is set and a request arrives on that host, the page
host the request acts for is the `host` query parameter (shell, socket) or the
`x-ravi-chat-host` header (writes), validated as a hostname and never the chat
host itself (400 otherwise). The Console still checks the Pages session against
that host's site. On the page's own host these inputs are ignored.

## Durable Object `PageChatRoom`

Binding `RAVI_PAGES_CHAT_ROOMS`, migration `v2-page-chat-rooms`
(`new_sqlite_classes`). It uses the WebSocket Hibernation API:
`ctx.acceptWebSocket(socket, ["u:<userId>"])` with the viewer and its join time
as the socket attachment; nothing else is stored, so an idle room costs nothing.

- `GET /connect` (Upgrade): accepts the server end, broadcasts presence, answers
  101. At most 256 sockets per room and 12 per user (429 `chat_rate_limited`).
- `POST /events`: re-validates the events and sends each one to every socket as
  `{type: "event", event}`, verbatim.
- Browser frames: at most 1 KiB of text. `{"type":"ping"}` is answered with
  `{"type":"pong"}` by the runtime's auto-response when available (no wake), or
  by the object. `{type: "typing"}` is relayed to the other sockets as
  `{type: "typing", userId, displayName}` at most once per 1.5 s per socket.
  Anything else is ignored.
- Presence is `{type: "presence", online: [{userId, displayName}]}`, one entry per
  user in join order, sent on every join, close and error; a closing socket is
  left out even while the runtime still lists it.

## Panel shell

`/_ravi/chat` is one self-contained HTML document (pt-BR): no external script,
style, font or image. CSP: `default-src 'none'`, script and style only by a
per-response nonce, `connect-src 'self' wss://<host>`, `img-src 'self' data:`,
`base-uri 'none'`, `form-action 'none'`, `frame-ancestors 'self'` (or
`https://<page host>` on the chat origin), plus `X-Frame-Options: SAMEORIGIN` on
the page's own host only. `Permissions-Policy` denies microphone, camera and
geolocation. Data reaches the script only as an escaped JSON block.

Behavior the panel MUST keep:

- The composer never blocks. Enter (not during IME composition; on touch
  keyboards the send button) moves the text to a pending bubble keyed by a
  `crypto.randomUUID()` `clientMessageId`; Shift+Enter is a newline. Sending,
  failed (with Tentar de novo / Editar / Descartar), waiting for the assistant,
  streaming, and waiting for confirmation are states of bubbles, never of the
  composer. A retry reuses the `clientMessageId`.
- Messages are deduped by `id` and by `clientMessageId`; grouped by author within
  five minutes; own messages on the right; the author's name inside the bubble.
  Text from people and the agent is written with DOM nodes (markdown subset:
  paragraphs, bold, em, code, fenced code, lists, headings as bold lines,
  `http(s)`/`mailto`/same-site links); nothing is set through `innerHTML`.
- `message.delta` appends to the streaming bubble (buffered until the message
  exists); `turn.status` shows a status line on the agent bubble (`label` or
  "na fila" / "pensando" / "esperando sua confirmação"), and a status for a
  message not yet known shows a thinking bubble in its place.
- Parts: `confirmation` shows Confirmar / Cancelar only to `forUserId`, others
  read "Esperando <nome> confirmar"; `tool` is a quiet chip; `actions` buttons
  send an action message and are disabled once answered; `card` is a card;
  `widget`, `view` and `chart` go through `renderBlock(block)`, with
  `window.raviChat.blockRenderers[kind]` as the plug-in point for the Pages
  runtime. Widget refs are looked up once through `/_ravi/chat/widgets`; the
  fallback shows the widget's `fields` labels with the block's data.
- Presence avatars (initials), "X está digitando…", read marks (`read` with the
  last seq, only while the panel is visible and scrolled to the end), and the
  unread count posted to the parent.
- The socket reconnects with exponential backoff (1 s to 30 s, jitter), on
  `online` and when the tab becomes visible; every (re)connect and every seq gap
  calls `list` with `afterSeq`. After three failed handshakes the panel calls
  `open` again, so an expired session shows "Entre para conversar".
- `mode=panel`: header with the room name, presence, the Sala / Só eu switch
  (`kind=shared|private`, remembered per path for the tab), a voice button when
  `voiceEnabled`, and a close button. `mode=page`: centered column, 16 px type,
  no close button. Light and dark follow `prefers-color-scheme`; the log is
  `aria-live="polite"` (streaming bubbles are `aria-busy`); targets are 44 px on
  coarse pointers; motion only without `prefers-reduced-motion`.

### Panel <-> parent messages

All `postMessage` traffic is checked by origin and source on both sides. Panel ->
parent: `ravi-chat:close`, `ravi-chat:unread {count}`, `ravi-chat:voice`.
Parent -> panel: `ravi-chat:visibility {open}`, `ravi-chat:focus`.

## Pages served with chat

"Chat on" for a viewer means the same flags as the voice Page Chat: the toolbar
with `pageChat.enabled`, or `guestChat.enabled`.

- Chat on: the page gets the dock script (pure ASCII). It owns
  `window.__raviChatDock` and opens a docked iframe to
  `/_ravi/chat?mode=panel&kind=shared&path=<path+query>` (to
  `RAVI_PAGES_CHAT_ORIGIN` with `&host=` when set): 400 px on the right under the
  Pages bar, a bottom sheet (86 dvh) under 640 px. It stays open across
  navigation in the tab, closes on the panel's message or the scrim, and returns
  focus to what opened it. For the toolbar it asks `open` once after load for the
  unread dot (skipped on the isolated origin).
- The bar shows "Fale com o Ravi" (a field-like button with an unread dot) next
  to the existing "Falar"; the guest floating button opens the same dock when it
  is on the page and keeps its voice link otherwise. With only the
  installation's Ravi answering (the Console model off), the guest still gets
  the dock and the button, but the button only opens the dock: no voice link,
  no head shim and no same-origin framing.
- `<ravi-chat>` in served HTML (`<ravi-chat></ravi-chat>`, `<ravi-chat/>`, with
  attributes, any case) becomes an iframe to
  `/_ravi/chat?mode=page&kind=shared&path=<path>` filling its container, `height`
  passed through (px, vh or %; default 600px), `kind="private"` honored. With
  chat off it becomes a note: "Entre para conversar" linking to the Console auth
  start for an anonymous viewer, "A conversa não está disponível nesta página"
  otherwise. HTML without chat is scanned only when its size is known and at most
  4 MiB, and served byte for byte unless the tag is present.
- Framing: chat-on HTML keeps `frame-ancestors 'self'` / `SAMEORIGIN` as for the
  voice frame; the Worker adds no `frame-src`, so a page's own CSP must allow
  the chat origin if it restricts frames.
