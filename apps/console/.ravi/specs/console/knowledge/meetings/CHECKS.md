---
id: console/knowledge/meetings
title: "Meeting Knowledge Sources Checks"
kind: feature
domain: console
capability: knowledge
feature: meetings
owners:
  - ravi-console
status: draft
---

# Meeting Knowledge Sources Checks

- Nothing is captured, and the announcement is unchanged, in an organization without Knowledge.
- The webhook answers 202 when the enqueue throws, and its response carries no organization or project id.
- Windows close at 60 s or more on a segment boundary, never pass 90 s or 1200 characters, and never span parts.
- A 3000-character segment splits at sentences and every piece keeps its time.
- The call clock equals the conversation's on every input the conversation can seek; a segment without an absolute time in a multi-part call has a null clock.
- Chunk text is `«Name»:` lines with sanitized names and neutralized text; no chat, email or host flag is stored.
- The source is `meeting:<id>`, tier `said`, `retain_until` from the meeting start plus the project's months; the same content again is `unchanged`.
- `gone`, `no_project` and `not_found` complete the job without retry; `not_ready` retries.
- Tick repair queues at most 25 per tick with key `meeting_repair:<id>`, and skips deleted sources and meetings whose repair already ran.
- Retention deletes the content of sources past `retain_until` and leaves the source `deleted`.
- The stored-transcript, delete and settings routes answer only the Console envelope; `settings` is matched before `:id`; delete and settings changes need project admin.
- Tests: `bun test src/server/console/meetings/ src/server/console/knowledge/producers/ src/server/console/knowledge/tick.test.ts src/server/console/knowledge/retention.test.ts src/features/meetings/` and the DB suite `src/server/console/knowledge/capture.db.test.ts`.
