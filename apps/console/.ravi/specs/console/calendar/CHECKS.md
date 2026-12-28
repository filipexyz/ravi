---
id: console/calendar
title: "Calendar sync and meeting assistant Checks"
kind: feature
domain: console
capability: calendar
owners:
  - ravi-console
status: draft
---

# Checks

- Settings belong to the owner of a personal Google connection; anyone else, and organization accounts, get `404`.
- `auto` is refused while `meetings.calendar_auto_record` is off, and a stored `auto` acts as `ask` then; only owners and admins change the policy, and a no-op change writes no audit.
- A mode other than `off`/`null` needs a writable project with `console.meetings`.
- `sync_enabled` needs a calendar scope (`calendar_scope_missing`).
- The Worker sync keeps no description or location, drops resources, caps attendees at 100 and titles at 300 characters, marks missing events deleted only after a complete listing, and stores `auth_required` without touching the events.
- `external_attendees` compares attendee emails with the owner and the organization's active members.
- The tick sends at most one bot per meeting key per organization, reuses a matching bot, honors explicit record over skip over `off` over `auto`, never auto-records a meeting with external attendees, and grants other owners a meeting viewer grant.
- Briefings are visible only to their owner; at most 20,000 characters.
- `GET /events` is limited to the signed-in person's rows, at most 31 days and 500 rows; `updatedSince` includes deletions.
- The session envelope rejects cross-site `POST` before auth; the CLI envelope needs `console.projects.read` to read and `console.projects.link` to write.
- Tests: `bun test src/server/console/calendar src/features/calendar workers/connectors/src/calendar-sync.test.ts`; with a migrated database, `ACCESS_TEST_DATABASE_URL` runs `calendar.db.test.ts` and `CONNECTORS_TEST_DATABASE_URL` runs `calendar-sync.db.test.ts`.
