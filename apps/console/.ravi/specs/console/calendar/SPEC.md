---
id: console/calendar
title: "Calendar sync and meeting assistant"
kind: feature
domain: console
capability: calendar
tags:
  - calendar
  - google-calendar
  - meetings
  - connectors
  - agent-assistant
owners:
  - ravi-console
status: draft
normative: true
---

# Calendar sync and meeting assistant

## Intent

A person who connected their Google account can turn on calendar sync on that
connection. The Console then keeps a small copy of the calendar's upcoming
window, shows the next meetings on the Meetings tab with a Record button,
records them automatically when the person chose that, and hands the same
events to the person's local Ravi (the "Ravi Calendar" provider), which runs
the briefing before and the follow-up after.

Everything is configured where the person connected the calendar: the Google
connection's drawer in Connectors. The local agent can read and change the
same settings through the CLI.

## Settings

One `calendar_settings` row per Google connection of a person
(`provider_connections.scope_kind = 'user'`), owned by that person. Fields:

| Field | Values | Default | Meaning |
| --- | --- | --- | --- |
| `sync_enabled` | boolean | `false` | the Worker syncs this connection's primary calendar |
| `record_mode` | `null`, `off`, `ask`, `auto` | `null` | `null` means never chosen: nothing is recorded and the local agent asks once |
| `project_id` | a project the owner can write | `null` | where recordings of this calendar go |
| `briefing_enabled` | `null`, boolean | `null` | the local Ravi prepares a briefing before each meeting |
| `briefing_minutes` | 5-240 | 30 | how long before the start |
| `followup_enabled` | `null`, boolean | `null` | the local Ravi runs the follow-up when the recording is ready |

- Only the connection's owner reads or changes its settings; an organization
  account (`scope_kind = 'organization'`) has no calendar settings.
- `record_mode = auto` needs the organization policy
  `meetings.calendar_auto_record` (`valueJson.enabled = true`), off by default
  and changed only by owners and admins. Without it, `auto` is refused with
  `403 POLICY_DISABLED`,
  and a stored `auto` acts as `ask` while the policy is off.
  The session envelope answers errors as `{ error: "<CODE>", message }`, the
  same codes as the CLI.
- `record_mode` other than `off` and `null` needs a `project_id` the owner can
  write and where `console.meetings` is enabled; otherwise `400`.
- The connection must have a Google scope that reads the calendar
  (`calendar.readonly` or `calendar`) for `sync_enabled = true`; otherwise
  `409 CALENDAR_SCOPE_MISSING` and the UI offers Reconnect.
- Every change writes an audit event `calendar.settings.updated` with the
  changed fields only.
- Revoking the connection deletes its settings and events (cascade).

## Sync (connectors Worker)

The connectors Worker's scheduled run (every 5 minutes) syncs each connection
with `sync_enabled`, a live status and a calendar scope, oldest
`last_synced_at` first, at most 50 per run:

- `GET calendars/primary/events` with `singleEvents=true`,
  `timeMin = now - 1 day`, `timeMax = now + 30 days`, at most 4 pages of 250,
  and a `fields` mask limited to what the table keeps.
- Each event is upserted by `(provider_connection_id, provider_event_id)`.
  Events in the window that the provider no longer returns get `deleted_at`.
  A complete listing is required for that step: when the page cap is hit,
  nothing is marked deleted on that run.
- Kept per event: title (at most 300 characters), start, end, all-day,
  status, the Google Meet link and code (`hangoutLink` or a video entry point
  on `meet.google.com`), organizer email, the owner's own response, attendees
  (email, display name, response, organizer, self; resources dropped; at most
  100), recurring event id, iCalUID and the provider's `updated`. The
  description and location are NOT kept.
- `external_attendees` is true when an attendee who is not a resource is
  neither the owner nor an active member of the organization (matched by
  normalized email).
- An auth failure (`401`/`403`/revoked refresh) sets `last_sync_error =
  'auth_required'` and keeps the stored events; any other failure stores a
  short error code. The access token never leaves the Worker.

## Recording decision

A meeting is identified, within one organization, by its Meet code and its
start time (`meeting_key = <code>@<start ISO>`). Several members can have the
same meeting in their calendars; the organization sends at most one bot per
meeting.

For each meeting starting within the next 20 minutes, the Console tick
(`/api/internal/calendar/tick`, every 5 minutes) gathers every non-deleted,
not cancelled row of that meeting in the organization whose owner did not
decline it, and decides:

1. A bot already exists for the meeting (any row has `meeting_bot_id`, or a
   bot of the organization with the same Meet code has `join_at` within 10
   minutes of the start and is not `failed`): link every row to it.
2. Any row has `record_decision = 'record'`: record, as that row's owner,
   into the decision's project (else the owner's `project_id`).
3. Any row has `record_decision = 'skip'`, or an owner's effective
   `record_mode` is `off`: do not record.
4. A row's owner has the effective mode `auto`, the policy is on, the meeting
   has no external attendee: record as that owner into their `project_id`.
   With external attendees `auto` acts as `ask`.
5. Otherwise do not record. `ask` waits for a decision from the person (the
   local Ravi asks; the Meetings tab offers Record).

Recording goes through the same service as a manual bot (limits, feature,
project write, notice in the call), with the event's title,
`joinAt = start - 1 minute` when that is still ahead, `clientRef =
calendar:<calendar_events.id>`, and no local installation. After the bot is
sent, every row of the meeting gets `meeting_bot_id`, and every other owner
who cannot read the bot's project gets a `meeting#viewer@user` grant (reason
`calendar attendee`), so each person who had the meeting opens the same page.
A failed decision is logged with its reason and retried on the next tick
while the meeting has not started.

A decision (`record`, `skip` or cleared) can be set on one's own row at any
time before the meeting starts. `record` within the 20-minute window sends
the bot at once.

## Briefing

The local Ravi can store one briefing per own event (Markdown, at most 20,000
characters). It is shown only to the event's owner: in the Upcoming list and
on the meeting page once a bot is linked. It is deleted with the event.

## Routes

The session envelope `/api/console/calendar/...` (session cookie, same-origin
check on `POST`) and the CLI envelope `/api/cli/calendar/...` (CLI bearer;
`console.projects.read` to read, `console.projects.link` to write) serve the
same handlers, always for the signed-in person in the active organization:

| Method and path | Does |
| --- | --- |
| `GET /` | `{ connections:[{ connectionId, email, displayName, hasCalendarScope, settings, lastSyncedAt, lastSyncError }], policy:{ autoRecordAllowed, canManage }, projects:[{ id, slug, name }] }` (projects the person can write) |
| `POST /settings` | `{ connectionId, syncEnabled?, recordMode?, projectId?, briefingEnabled?, briefingMinutes?, followupEnabled? }`; answers the connection entry |
| `GET /events?from=&to=` | the person's events, start ascending; default now-1h to now+7d, at most 31 days and 500 events; each with `id, title, startAt, endAt, allDay, status, meetingUrl, meetingCode, organizerEmail, selfResponse, attendees, externalAttendees, recordDecision, effectiveRecordMode, recording:{ meetingId, status, ready, projectId } \| null, hasBriefing, updatedAt, deletedAt` |
| `GET /events/<id>` | one event, plus `briefing` |
| `POST /events/<id>/decision` | `{ decision: "record" \| "skip" \| null, projectId? }` |
| `POST /events/<id>/briefing` | `{ markdown }` (empty string deletes) |
| `GET /briefings/<meetingId>` | `{ briefing: { eventId, markdown, updatedAt } \| null }`: the person's own briefing for that bot |
| `GET /policy`, `POST /policy` | session only: `{ autoRecordAllowed }`; owners and admins change it |

`GET /events` with `updatedSince=<ISO>` also returns rows deleted since then,
so the local mirror can drop them.

## Agent assistant (local Ravi)

The public contract for the local side (OSS `calendar/meeting-assistant`
spec, provider `ravi-calendar`): the local Ravi reads `GET /` and `GET
/events` live (it keeps no copy of the events), only on the operator's own
turns, and runs, on the operator's own routine session, the briefing (`briefing_minutes` before the start), the ask for
meetings whose effective mode is `ask` and that have no decision, and the
follow-up once `recording.ready` is true. Policy (who may record, external
attendees, the organization rule) is decided only by the Console.
