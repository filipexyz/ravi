---
id: console/calendar
title: "Calendar sync and meeting assistant: Why"
kind: feature
domain: console
capability: calendar
owners:
  - ravi-console
status: draft
---

# Calendar sync and meeting assistant / WHY

On 2026-10-18 Luís asked for the user's calendar to feed the meeting system,
with the agent helping around meetings (a briefing before, other methods
after), and answered the study's D1-D8 with yes. He then asked for the
recording choice to be a setting in the Console "where I link my calendar",
per person, and pointed out that several members of one organization can have
the same event.

- The Console syncs (D1), not only the local Ravi, so recording happens with
  the operator's computer off and the Meetings tab can list what is coming.
  Provider tokens can only be decrypted inside the connectors Worker, so the
  sync runs in its scheduled job; a 5-minute listing of the window replaces
  push notifications for now (one channel per person and renewals add moving
  parts for little gain at this scale).
- Our own sync with the connector's token (D2): one OAuth, the token never
  leaves the Console, and the recording vendor stays hidden.
- Recording is off until chosen, and meetings with people outside the
  organization always ask (D3), because the bot appears in other people's
  call. The organization rule `meetings.calendar_auto_record` keeps owners
  and admins in charge of automatic recording.
- One bot per meeting per organization, keyed by Meet code and start, with
  the narrowest choice winning: an explicit "record" from someone who will be
  there wins, then any "don't record" (an explicit skip or a person's `off`)
  stops automatic recording. Other attendees get a viewer grant instead of a
  second bot or a copy.
- Bots are sent 20 minutes ahead at most: a meeting moved after that is rare,
  and nothing has to be rescheduled with the vendor.
- Read only (D6): the description and location are not kept, because they
  are where outsiders write and where prompt injection hides.
