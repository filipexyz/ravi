---
id: console/knowledge/meetings
title: "Meeting Knowledge Sources"
kind: feature
domain: console
capability: knowledge
feature: meetings
tags:
  - knowledge
  - meetings
  - transcripts
  - retention
owners:
  - ravi-console
status: draft
normative: true
---

# Meeting Knowledge Sources

## Intent

A call recorded by the Console's meeting bot becomes searchable, citable
knowledge of the organization that recorded it, and stays readable after the
vendor deletes the media (7 days). The transcript is kept for the project's
retention (12 months by default, 1 to 36), the bot says so when it joins, and
a project admin can delete it.

Capture runs only where Knowledge is enabled for the organization
(`isKnowledgeEnabledForOrganization`). Elsewhere nothing is stored and the bot
announces exactly what it announced before Knowledge existed.

## Capture points

All three enqueue one ingestion job and then drain jobs in the background. The
source `meeting:<meetingId>` is upserted first (the job needs its id) and is
never revived once a person deleted it.

| Point | Trigger and idempotency key | When |
| --- | --- | --- |
| Vendor webhook (`maxDuration 300`) | `meeting_ready:<id>` | the bot turned `done`, the ready notification fired, the bot has a project |
| Recording read (`GET …/meetings/<id>/recording`, the path `ravi meetings fetch` runs) | `meeting_repair:<id>` | Knowledge on, no readable document, the source is not `deleted`, no `meeting_repair:<id>` job yet |
| Knowledge tick (every 10 minutes) | `meeting_repair:<id>` | see Tick repair |

The webhook answers `202` whatever happens to Knowledge: every Knowledge step is
inside a try/catch, and the webhook response never carries the organization or
project ids. The read repair never delays or fails the read.

## Loader

`loadRecordingForSystem(organizationId, meetingId)` reads the bot row and the
vendor's recordings without a project-access check (it runs as the system) and
downloads each part's transcript in order. Each segment keeps its part index and
gets a call-clock time:

- one part: the segment's own `startSeconds`;
- several parts: seconds since the first part started, from the segment's
  absolute time, when every part has a start time and the segment has one;
- otherwise null. Knowledge never stores a guessed time; on every input the
  conversation can seek, this clock equals `features/meetings/conversation.ts`.

Outcomes: `not_found` (no row, or not a uuid), `not_ready` (not `done`, or no
vendor bot; the job retries with `meeting_not_ready`), `no_project`, `gone`
(the vendor answers 404, or every part is deleted or expired). A transcript the
vendor is still processing retries. `gone`, `no_project` and `not_found`
complete the job without retry and are never repaired again.

## Windows

- Segments are ordered by part, then time. A window never spans two parts.
- A window closes at a segment boundary once it spans at least 60 s, and before
  a segment that would take it past 90 s or 1200 characters.
- A segment over 1200 characters is split at sentence boundaries; every piece
  keeps the segment's time.
- Each line is `«<speaker>»: <text>`: the name through `sanitizeSpeakerName`,
  the text through `neutralizeKnowledgeText`. Chat messages, participant emails
  and host flags are never stored.

| Chunk field | Value |
| --- | --- |
| `stableKey` | `t<round(call or part seconds)>:<speakerId, or sha256(name)[0..8]>:p<part>` |
| `location` | `{ kind:"meeting", meetingId, part, startSeconds (call clock or null), endSeconds, partStartSeconds, recordedAt }` |
| `metadata` | `{ segmentKind:"meeting_window", speakers:[{id,name}], speakersFolded, lines:[{speakerId, speaker, t}] }` |

Ingest: `sourceType meeting`, `trustTier said`, title (the meeting's, else
`Meeting <YYYY-MM-DD>`), `parserVersion knowledge-meeting-windows-v1`,
`sourceRef {meetingBotId, projectId}`, content hash over the joined chunk texts,
and no raw text copy (so deleting the chunks deletes the transcript). The same
content again is `unchanged`.

## Retention

`projects.metadata_json.knowledge.meetingRetentionMonths`, an integer 1-36,
default 12. `retain_until` is the meeting's recording start (else its creation)
plus that many months. Changing the setting recomputes `retain_until` for the
project's meeting sources. The tick deletes the content of every source past
`retain_until` (`deleteKnowledgeSourceContent`, reason `retention`); the source
row stays as `deleted`, so it is never captured again.

## Announcement

`recordingAnnouncement(botName, language, retentionMonths)`. The call site
passes the project's months when Knowledge is enabled, else null. With null the
text is unchanged; with a number:

- pt: "<bot> entrou para gravar e transcrever esta reunião. A transcrição fica
  guardada por <n> meses no Ravi desta organização para consulta da equipe e
  pode ser apagada a pedido. Quem não concordar pode remover este participante."
- en: "<bot> joined to record and transcribe this meeting. The transcript is kept
  for <n> months in this organization's Ravi so the team can look things up,
  and can be deleted on request. Anyone who does not agree can remove this
  participant."

## Stored transcript and deletion

Console session envelope only (`/api/console/projects/<p>/meetings/...`); the
CLI envelope answers 404 for these:

| Route | Access | Does |
| --- | --- | --- |
| `GET settings` | project read | `{ transcriptRetentionMonths, knowledgeEnabled, canManage }`; matched before `:id` |
| `POST settings` | project admin | `{ transcriptRetentionMonths: 1..36 }`, else `400 PAYLOAD_INVALID` |
| `GET <id>/stored-transcript` | project read | `{ segments:[{speaker, speakerId, t, text}], documentVersion, retainUntil }`, `404` when nothing is kept |
| `POST <id>/transcript/delete` | project admin | deletes every version's content, marks the source `deleted`; `{ deleted:true, chunks }` |

## Tick repair

Done meetings with a vendor bot and a project, created in the last 7 days, in
organizations with Knowledge on, with no readable document, skipping: a
`deleted` source, any `meeting_repair:<id>` job (whatever its outcome), and a
`meeting_ready:<id>` job that is queued, running, failed, canceled, or completed
with a terminal outcome. It scans 200 rows and queues at most 25 per tick.

## Acceptance

- `bun test src/server/console/meetings/ src/server/console/knowledge/producers/ src/features/meetings/`
- `KNOWLEDGE_TEST_DATABASE_URL=… bun test src/server/console/knowledge/capture.db.test.ts`
