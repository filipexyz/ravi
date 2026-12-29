---
id: console/meetings
title: "Cloud meeting bots"
kind: feature
domain: console
capability: meetings
tags:
  - meetings
  - google-meet
  - recall
  - billing
  - agent-inbox
owners:
  - ravi-console
status: draft
normative: true
---

# Cloud meeting bots

## Intent

`ravi meetings join` sends a bot into a Google Meet call from the cloud, so the
local Ravi does not need a browser. The Console owns the vendor, the key, the
lifecycle, the limits and the usage; the local Ravi owns the recording once it
arrives (the `meeting.raw` artifact and the handoff to the session that asked).

The vendor is Recall.ai, and it stays behind the Console: to users and to the
OSS the bot is Ravi's own. Google Meet is the only platform: other links are
refused until the owner adds a platform.

Nothing that leaves the Console MAY name the vendor or carry its ids or links:
CLI responses, inbox items, error messages, media downloads and the bot's name
and chat notice in the call. The vendor lives only in server code, the
`provider` and `providerBotId` columns, the environment and the internal
webhook route.

## Access

Cloud meeting bots MUST be gated by the `console.meetings` feature, which is
entitlement-required. Organizations that existed when the feature shipped hold
an entitlement granted by migration `0051_meeting_bots`; organizations created
later start without it. The feature applies to organization roles owner,
admin and developer.

Requests come from the CLI with the scopes every CLI session already has:
`console.projects.read` to read and `console.projects.link` to send or remove a
bot. Project access MUST be checked with `findAccessibleProjectRecord`
(`write` to send or remove, `read` otherwise), and a bot MUST be visible only
in the project it was sent from.

## CLI contract

Under `/api/cli/projects/<projectRef>/meetings`:

| Method and path | Does |
| --- | --- |
| `GET /` | the project's bots, newest first (`?limit=`, at most 100) |
| `POST /` | sends a bot; `201` with `{ meeting, limits }` |
| `GET /<id>` | one bot |
| `POST /<id>/leave` | asks the bot to leave; `{ left: false }` when it is not in a call |
| `GET /<id>/recording` | transcript, participants, chat and media paths; `409 CONFLICT` until the bot is `done` |
| `GET /<id>/media/<audio\|video>?part=<n>` | the file itself, streamed through the Console with the same bearer; `404` when that part has no such media |

`POST /` body, with no other fields:

| Field | Rule |
| --- | --- |
| `meetingUrl` | a Google Meet link or code; normalized to `https://meet.google.com/<code>` |
| `botName` | 1-100 characters, default `Ravi` |
| `title` | at most 200 characters |
| `language` | `auto` or a language code such as `pt` or `en`, default `pt` |
| `joinAt` | ISO 8601, at most one minute in the past and up to 30 days ahead; omitted, or not in the future, joins now |
| `clientRef` | at most 200 characters, echoed back and in inbox items (the OSS puts its `meeting.join` artifact id here) |
| `announce` | default `true`: the bot posts and pins a recording notice in the meeting chat when it joins |
| `maxMinutes` | 5-480, lowers the recording cap for this bot |

Errors use the CLI envelope: `400 PAYLOAD_INVALID` (body, non-Meet link,
vendor refusal), `403 PROJECT_ACCESS_DENIED`, `403 ORG_ACCESS_DENIED` (feature
off), `404 NOT_FOUND`, `409 CONFLICT`, `429 RATE_LIMITED` (limits, or no vendor
bot available), `503 SERVER_UNAVAILABLE` (vendor not configured or failing).

A vendor failure when creating the bot that the user cannot fix by retrying (billing `402`, credentials
`401`/`403`, outage `5xx`, timeout, unknown error) MUST be reported to Sentry
from the service, tagged `feature=meetings`, `provider`, `operation` and
`provider_status`, with the meeting row id and no URL, key or vendor body; an error that is not a
vendor response is reported with a fixed message and only its name. A
typed CLI error is a handled response, so the router never reports it: a
failure that is only turned into `503` is invisible (30/11: every join failed
with the vendor's `402` and nothing reached Sentry). Vendor `400` and `507` are
the caller's to fix or retry and are not reported. A `402` says in the message
that the provider account needs payment and that a Console admin must settle it.

A bot the vendor was asked to create that fails, on join or later, MUST leave a
`meetings.recording.failed` inbox item: for the installation that asked for it,
or, when no installation asked (calendar auto-join, Console UI), for the member
who requested it. A refusal by a local limit, before anything is sent to the
vendor, writes no item. A ready recording still goes only to the installation
that will fetch it. Neither writing the item nor reporting the failure can
change the answer of the join; a failed write is logged by name and is not
retried.

The recording response is Ravi's shape, never the vendor's:

```ts
{
  meeting: MeetingBot;
  transcript: { status: "done" | "failed" | "processing" | "none"; segments: Array<{
    speaker: string | null; speakerId: string | null; isHost: boolean | null;
    startSeconds: number | null; endSeconds: number | null; startedAt: string | null; text: string;
  }> };
  participants: Array<{ id: string; name: string | null; isHost: boolean | null }>;
  chat: Array<{ sender: string | null; senderId: string | null; atSeconds: number | null;
    sentAt: string | null; to: string | null; text: string }>;
  media: Array<{ kind: "video" | "audio"; format: string; path: string; part: number; expiresAt: string | null }>;
  recordings: Array<{ startedAt: string | null; completedAt: string | null; expiresAt: string | null }>;
}
```

Participant emails MUST NOT leave the Console. `media[].path` is a Console path
under this contract; the Console streams the vendor's file through it and MUST
NOT hand out the vendor's link or copy media into its own storage. The vendor
deletes media after its retention (7 days), and `expiresAt` says when.

## Console UI

Each project has a **Meetings** tab (`/p/<project>/meetings`), shown when
`console.meetings` is enabled for the viewer. It reads and writes through the
session envelope `/api/console/projects/<projectRef>/meetings/...`, which
serves the same routes as the CLI contract above with the session cookie and
MUST check `console.meetings` access before routing. Because the cookie signs
it, every `POST` there MUST first pass the same-origin check
(`isTrustedConsolePost`: `Sec-Fetch-Site: same-origin`, else a Console
`Origin`) and answers `403 {"error":"forbidden"}` otherwise, before auth. Bots sent from the UI
carry no local installation, so a ready recording writes no inbox item for them, and a
bot that fails writes one for the member who sent it (see Agent inbox); the UI
shows `ravi meetings fetch <id>` to bring one into a local Ravi.

- The list shows the project's bots newest first with their state in words
  (Scheduled, Starting, Joining, Waiting to be let in, In the call,
  Recording, Processing, Ready, No recording) and refreshes while any bot is
  still moving. A bot in the waiting room is called out so someone admits it.
- "Record a call" sends a bot with a Meet link, an optional title, the
  language and an optional join time.
- Until it is `done`, a bot's page shows where it is as steps (sent,
  scheduled, joining or waiting to be let in, recording with a live counter,
  preparing the recording), why it ended without a recording, the call's
  facts, and a "Remove Ravi" / "Stop recording" action while it is in a call
  (confirmed first).
- Once `done`, the page puts the player and the conversation side by side on
  one clock. The conversation is the transcript in turns by speaker with the
  chat placed where it was sent; selecting a line or a time plays from there,
  the line being said is highlighted and kept in view while it plays, and
  scrolling by hand stops following until asked again. A conversation map
  shows who spoke when, the chat and the search hits, and seeks. Search
  ignores case and accents; a filter shows what each person said, with their
  share of the talk. `?t=<seconds | m:ss | 1m35s>` opens the call at that
  moment. Downloads cover each media file and the transcript as text, and
  the page says when the recording expires and shows `ravi meetings fetch`.
  A recording in several parts plays on one clock placed by the segments'
  absolute times; without them, times don't seek.
- When the recording has no transcript to show (the media expired, or the
  recording never loaded) and the organization uses Knowledge, the page
  shows the transcript Ravi kept (`GET <id>/stored-transcript`) as the
  conversation, with the notice "Media expired; showing the transcript Ravi
  kept." `?t=` still opens the moment. "Nobody spoke" is said only when a
  transcript was made and is empty. The decisions live in pure helpers of
  `conversation.ts` (`conversationSource`, `recordingFromStored`,
  `emptyTranscriptCopy`, `recordingNeedsStored`, `recordingShowsSkeleton`). A
  recording that already loaded is judged by its own data: a failed background
  refresh keeps the player and conversation on screen, and the loading skeleton
  shows only while nothing is on screen yet. There is no `?part=` link: `?t=`
  already seeks across parts.
- Project admins get "Delete transcript" on a call (confirmed first;
  `POST <id>/transcript/delete`) and "Keep transcripts for N months" on the
  list (`GET|POST settings`, 1-36), both only when Knowledge is enabled.
- In this envelope `media[].path` points at the session route. The media route
  passes a single-range `Range` header to the vendor and answers `206` with
  its `content-range`, so players can seek; `?inline=1` serves the file
  `inline` instead of as an attachment. The UI never shows vendor names,
  links or failure codes as such: failure sub-codes become sentences.

### Console-only routes

The session envelope also serves these; the CLI envelope answers `404` for
them. `settings` is matched before `<id>`.

| Method and path | Access | Does |
| --- | --- | --- |
| `GET settings` | project read | `{ transcriptRetentionMonths, knowledgeEnabled, canManage }` |
| `POST settings` | project admin | `{ transcriptRetentionMonths: 1..36 }`; recomputes retention of kept transcripts |
| `GET <id>/stored-transcript` | project read | the kept transcript `{ segments:[{speaker, speakerId, t, text}], documentVersion, retainUntil }`, `404` when none |
| `POST <id>/transcript/delete` | project admin | deletes the kept transcript for good; `{ deleted: true, chunks }` |

Reading `GET <id>/recording` also queues a Knowledge repair when the call has
no kept transcript yet (`knowledge/meetings`); it never delays the read.

## Sharing and reading across organizations

A meeting is shared, never moved: access is granted to a person, and every
read goes back to the organization that recorded it. Nothing is copied into
another organization.

### Who can see a meeting

`resolveMeetingForUser` (`src/server/console/meetings/sharing.ts`) is the
single check. A person sees a meeting as:

- `member` when they hold an active membership in its organization, the
  organization has `console.meetings`, their role is authorized for it, and
  they can read the meeting's project;
- `guest` otherwise, when an unrevoked, unexpired `meeting#viewer@user` tuple
  in `access_grants` names them (`canUserViewMeeting`) and the organization
  still has `console.meetings` (an organization that loses the feature takes
  its guests' access with it).

Everything else, including a suspended organization or a meeting outside any
project, MUST answer `404 NOT_FOUND`, so the meeting's existence does not leak.

### Sharing one meeting

Session envelope only (the CLI envelope answers `404`), under
`/api/console/projects/<projectRef>/meetings/<id>/`:

| Method and path | Access | Does |
| --- | --- | --- |
| `GET access` | project read | `{ grants }`: who was given it, each with `email`, `name`, `createdBy`, `createdAt`, `expiresAt`, `path` and an absolute `url` |
| `POST share` | project write | `{ email, expiresAt?, reason? }`; `201` with `{ grant, created, userCreated }`, `200` when it updated an existing grant |
| `POST unshare` | project write | `{ grantId }`; `{ revoked }`, `false` when it was already gone |

- Sharing the same meeting with the same person again updates that grant
  (expiry, reason). Expiry, when given, is in the future and at most 365 days
  out. A new email creates a stub user claimed at first sign-in with a
  verified email (as in `console/access`); a suspended user is `409
  user_inactive`.
- No email is sent: the Console shows the link (`/shared/meetings/<id>`) to
  copy.
- Writes audit `access_grant.created|updated|revoked` in the meeting's
  organization.

### The shared meeting page

`/shared/meetings/<id>` is a top-level route (`shared` is a reserved slug) that
works for members and guests alike, outside any organization's workspace. It
reads through `GET /api/console/shared/meetings/<id>` and streams media through
`GET /api/console/shared/meetings/<id>/media/<kind>?part=<n>` (same `Range`
and `?inline=1` rules as the project route). The response carries the meeting,
its organization and project names, the `access` it was opened with and the
recording once `done` (`null` before). Only a member reading inside the
meeting's organization gets `meetingUrl` and `clientRef`; for guests and
cross-organization CLI reads they are empty, so a shared recording never opens
the room's later calls. Guest views audit `meetings.read.guest`, at most once
per person and meeting every 30 minutes (the page refreshes while the call is
processing). A guest gets the player and the conversation only: no
Share, no leave, no Knowledge actions, no workspace. Meetings shared with a
person are listed under "Shared with you" (`listMeetingsSharedWithUser`).

### The organization's policy for outside agents

`organization_policies` holds per-organization switches by `key`. The key
`meetings.external_agents` (`{ enabled: boolean }`) is off by default: when
off, only CLI sessions logged into the meeting's own organization can read its
meetings. `GET|POST /api/console/meetings/settings` reads and changes it
(`{ externalAgents }`) for the organization of the open page (`x-ravi-org`),
not the last one picked; only owners and admins change it, and a real change
audits `organization_policy.updated`. The organization's General settings show
it as "Agents from other organizations can read meetings".

### CLI read

`POST /api/cli/meetings/read` with exactly one of `{ url }` (any Console
meeting link: `/p/<project>/meetings/<id>`, `/<org>/p/<project>/meetings/<id>`
or `/shared/meetings/<id>`) or `{ meetingId }`. It needs
`console.projects.read`, is not tied to a project, and answers
`{ meeting, organization, project, access, crossOrganization, transcript,
participants, chat, recordings }` in the recording shape above, without media
paths.

- The CLI user must see the meeting by the rule above (`404` otherwise).
- When the session's organization is not the meeting's, the read is
  cross-organization: the meeting's organization MUST have
  `meetings.external_agents` on, or the read is `403 ORG_ACCESS_DENIED` with
  `details: { reason: "external_agents_disabled", organization: { name } }`.
  Allowed and refused cross-organization reads audit `meetings.read.external`
  and `meetings.read.external_denied` in the meeting's organization, with the
  reading organization and installation. A read inside the meeting's own
  organization is a project read and writes no audit.
- The policy never opens a meeting the person cannot see.
- A meeting that is not `done` is `409 CONFLICT`.
- The read uses the vendor's recording, so after the vendor's retention
  (7 days) a cross-organization or guest read has no transcript; the
  transcript Ravi keeps for Knowledge is not exposed here.

## Recording and consent

A bot MUST join under a visible name and MUST NOT bypass the Meet lobby: it
waits to be admitted for at most 10 minutes. Unless `announce` is `false`, it
posts and pins a notice in the meeting chat saying it is recording and that
anyone who disagrees can remove it. When the organization uses Knowledge the
notice also says the transcript is kept for the project's months (12 by
default) in the organization's Ravi and can be deleted on request; the exact
pt and en texts are in `knowledge/meetings`. It records mixed video (mp4) and mixed
audio (mp3), participant events and a transcript with speakers, and leaves by
itself 30 seconds after everyone else left, after 15 minutes alone, or at its
recording cap.

Bots also come from calendars (`console/calendar`): the calendar tick sends one
through the same service, as the member who chose to record, with `clientRef =
calendar:<calendar_events.id>` and no local installation, at most one per
meeting per organization. Every member whose calendar has that meeting is
linked to the same bot and gets a viewer grant when they cannot read its
project.

## Limits

Before sending a bot the Console MUST resolve an allowance from the entitlement
limits (falling back to the defaults), the organization's estimated spend this
UTC month, and its open bots: rows in `requested`, `joining`, `waiting_room`,
`in_call` or `recording` created in the last 24 hours. Each open bot reserves
its whole cap against the budget.

| Limit (`valueJson.limits`) | Default | Bounds |
| --- | --- | --- |
| `maxConcurrentBots` | 3 | 1-50 |
| `maxRecordingSeconds` | 10800 | 300-28800 |
| `monthlyBudgetUsd` | 30 | 0-10000 |

The new bot's cap is the smallest of `maxRecordingSeconds`, `maxMinutes` and
what the remaining budget pays for; under 300 seconds the request is refused.
After its row is written, and before the vendor is called, the Console MUST
count the open bots again with the new one included; when the count or the
reserved budget is over, the row ends `failed` (`limit_exceeded`) and the
request is refused, so parallel joins cannot pass the caps together.
Calls to the vendor's API time out after 15 seconds (`503`).

## Lifecycle

States: `requested` (scheduled or being created), `joining`, `waiting_room`,
`in_call`, `recording`, `ended`, `done`, `failed`. Status webhooks MUST only
move a bot forward and MUST NOT change `done` or `failed`.

`POST /api/internal/meetings/recall/webhook` (`maxDuration 300`) receives the
vendor's webhooks; when a bot turns `done` it also queues the Knowledge capture
(`knowledge/meetings`) without ever changing the `202`. It
MUST verify the signature (HMAC-SHA256 over `id.timestamp.body` with the
`whsec_` secret, `webhook-*` or legacy `svix-*` headers, timestamps within five
minutes), MUST ignore bots this Console did not create, and MUST record each
delivery id once in `provider_webhook_deliveries` so retries change nothing.
A delivery whose processing fails MUST be forgotten, so the vendor's retry is
processed; usage is written before the bot turns `done` or `failed`, and usage
and inbox writes are idempotent, so a repeated attempt bills and notifies once.

| Vendor event | Effect |
| --- | --- |
| `bot.joining_call` / `bot.in_waiting_room` / `bot.in_call_not_recording` | `joining` / `waiting_room` / `in_call` |
| `bot.in_call_recording` | `recording`, first `recordingStartedAt` |
| `bot.call_ended` | `ended`, `endedAt`, the sub-code |
| `bot.done` | `done`; seconds and transcript state read from the vendor's recordings; with nothing recorded, `failed` with the last sub-code |
| `bot.fatal` | `failed` with its sub-code |
| `transcript.done` / `transcript.failed` | `transcriptStatus` |

## Metering

When a bot reaches `done` or `failed` the Console MUST record, once, usage
events with source `meetings`, event type `meetings.recording_closed` and
idempotency key `meetings.recording_closed:<meetingBotId>:<metricKey>`:

| Metric | Unit | Notes |
| --- | --- | --- |
| `meetings.bots` | count | carries `estimatedCostUsd` and `priceVersion` |
| `meetings.recording_seconds` | seconds | from the vendor's recording timestamps, else from webhook timestamps; at most the cap plus 120 seconds |

The estimate is recording plus transcription per second (`meetings-2026-01`:
US$ 0.50 and US$ 0.15 per hour). These events MUST NOT be accepted through the
serving-plane usage ingest.

## Agent inbox

When a bot is `done` and its transcript is no longer `pending`, the Console MUST
record one agent inbox item for the local installation that sent it (target
`local_installation`), and none when there is no installation or it is gone.
When a bot the vendor was asked to create is `failed`, the item goes to that
installation or, with none, to the member who requested the bot (target
`user`):

| Field | Value |
| --- | --- |
| `category` | `meetings` |
| `eventType` | `meetings.recording.ready` or `meetings.recording.failed` |
| `dedupeKey` | `meetings:bot:<id>:ready` or `:failed` |
| `sensitivity` | `restricted` |
| `payload` | `meetingId`, `projectId`, `platform`, `meetingCode`, `title`, `clientRef`, `status`, `statusSubCode`, `transcriptStatus`, `recordingSeconds`, `failureReason`, `endedAt`, `requestId` |

The item MUST NOT carry transcript text, the meeting URL or media links: the
local Ravi fetches them with `GET /<id>/recording`.

## Audit

Sending a bot MUST write `meetings.bot.created`; asking it to leave MUST write
`meetings.bot.leave_requested`. Sharing writes `access_grant.created|updated|revoked`,
guest views `meetings.read.guest`, cross-organization CLI reads
`meetings.read.external` or `meetings.read.external_denied`, and policy changes
`organization_policy.updated`, all in the meeting's organization.
