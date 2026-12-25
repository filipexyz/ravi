---
id: console/knowledge/proposals
title: "Knowledge Proposals and /faq"
kind: feature
domain: console
capability: knowledge
feature: proposals
tags:
  - knowledge
  - governance
  - faq
owners:
  - ravi-console
status: draft
normative: true
---

# Knowledge Proposals and /faq

## Intent

An installation proposes; a project admin decides in the browser. Approved
notes and corrections become `approved` sources, approved local transcripts
become `said` meeting sources, and a gap (a question a contact asked that
knowledge could not answer) is answered on the project's public `/faq`.

## CLI

- `POST /api/cli/knowledge/proposals` (scope `console.knowledge.write`): body
  `{kind, project, title, body, evidence[], supersedes, requestedAudience,
  dedupeKey, idempotencyKey}`.
  - Body limits: note and correction 8000 chars, gap 1000, transcript 2 MB of
    `transcription.json` text with a `segments` array. Over the limit is 400
    `PAYLOAD_INVALID`; over the route cap (2.5 MB) is 413.
  - `project` is required except for notes. An unreadable project is 404.
  - Gaps carry a `contacts` audience whose `localInstallationId` is forced to
    the caller's installation; notes, corrections and transcripts carry
    `members`. Corrections name `supersedes`.
  - `evidence[]` items are `{ref, textHash}`; `textHash` may be empty. For a
    `kc:<chunkId>` ref of the caller's organization the Console stores the
    chunk's own `text_hash` and never the client's; other refs keep what was sent.
  - A pending gap with the same `(organization, installation, dedupeKey)`
    increments `waiting_count` and answers `deduped: true`. The same
    `idempotencyKey` (unique per organization) answers the same proposal; from
    another installation it is 409.
  - `expires_at` is 30 days out. `proposed_by_json` is the caller facts.
  - 201 `{proposal, deduped:false}`; a dedupe or replay answers 200.
- `GET /api/cli/knowledge/proposals/:id`: 404 unless the same organization and
  the same installation or project read. Approved gaps include `answer` and
  `faq {url, anchor}`.
- `GET /api/cli/knowledge/digest?since=`: this installation's open gaps,
  pending counts in scope and suspended marks in scope, with card URLs.
- `POST /api/cli/knowledge/mirror`: see `console/knowledge/marks`; also writes
  `local_installations.metadata_json.knowledgeInstances` by `jsonb_set` merge and
  returns `raviHosts` (default hosts and active custom domains of the org's
  active sites).

## Decisions

- Only a web session decides, on `/k/[id]` (`POST /api/console/knowledge/cards/proposals`,
  trusted same-origin, not impersonated, 303 `/k/<id>?done=<decision>`).
- Project items need project admin; org-level items need org owner or admin.
- Gaps: `publish` or `dismiss`. Other kinds: `approve` or `reject`. Dismiss
  and reject set `rejected`.
- Approval calls the producer without `jobId`: `note:<id>` (`manual_note`,
  `approved`, body split at 1200 chars, `metadata.evidence`; corrections add
  `metadata.corrects`), or `transcript:<id>` (`meeting`, `said`, windowed like
  meetings, retained per the project's meeting retention).

## Bodies are purged

A proposal's `body` is what a person or a contact wrote. It is kept only while
someone may still need to read it; purging sets `body` null and keeps
`body_hash` (sha256 hex of the body):

- a transcript, as soon as it is approved or rejected (an approved one lives on
  as its `transcript:<id>` source);
- any proposal when the tick expires it;
- gap and transcript bodies 30 days after they closed
  (`coalesce(decided_at, updated_at)`), by the tick;
- the transcript proposal behind a `transcript:<id>` source whose content is
  deleted (`deleteKnowledgeSourceContent`).

A purged body reads as `""` in `KnowledgeProposalView` and on the card. A gap's
body (a contact's words) is neutralized with `neutralizeKnowledgeText` on
output: in the proposal view and as the digest's `question`.

## /faq

`publishFaqAnswer`:

1. The project's default active site; none is 409 `faq_site_unavailable`.
   A site whose default visibility is not public is 409 `faq_site_not_public`
   (a public route on a private site is not public).
2. A session lock `pg_try_advisory_lock(hashtext('knowledge_faq:'||projectId))`
   on its own single connection, retried every 500 ms for 30 s, else 409
   `faq_busy`. Steps 3–7 run under it.
3. When the active release serves `/faq` from someone else's page (no
   `managedBy:"faq"` mark and not the `knowledge-faq` artifact, or a faq mark
   suspended for a new version), 409 `faq_route_taken`; it is never overwritten.
4. Render every approved gap of the project from the database plus this one:
   `<html lang="pt-BR">`, title "Perguntas frequentes", one
   `<section><h2 id=anchor>` per entry, all escaped, no script or external asset.
   The anchor is the folded question slug (≤ 48 chars, `-2`, `-3` on collision).
5. Upload session, server-side PUT of `index.html`, finalize with route `/faq`
   `visibility: public` and `replaceRelease: false`, as the organization
   (`system` actor, owner role).
6. Capture the route synchronously with `faqHtmlSha256`, so the first capture is
   `approved`; then mark it `managedBy:"faq"` with the hash for the union of the
   approved gaps' contacts audiences.
7. Store `answer_text`, `faq_question`, `result_json {anchor, url, releaseId,
   routeId, documentId}` and the decision.
8. Record `knowledge.gap.answered` for the proposal's installation:
   payload `{proposalId, projectId}`, links `{cardUrl, faqUrl}`, no text.

## One-card page

`GET /k/[id]` loads the proposal first, builds the workspace for its
organization, and requires project read (org owner or admin for org-level
items); anyone else sees the same not-found view as a missing id. A gap shows
the question as a quote, the waiting count, an Answer field (≤ 2000), the
editable "Question as shown on /faq", the audience chips and Publish/Dismiss.
Other kinds show the body (transcripts: the first 40 lines and a count), the
evidence refs, the `Project members` chip and Approve/Reject.
