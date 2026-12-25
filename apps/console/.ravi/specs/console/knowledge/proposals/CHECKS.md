---
id: console/knowledge/proposals
title: "Knowledge Proposals Checks"
kind: feature
domain: console
capability: knowledge
feature: proposals
owners:
  - ravi-console
status: draft
---

# Knowledge Proposals Checks

- `src/server/console/knowledge/faq.test.ts`: `renderFaqHtml` escapes
  `<script>`, has `lang="pt-BR"`, one `h2[id]` per entry and no script, link or
  image; anchors fold, cap at 48 chars and number collisions.
- `src/server/console/knowledge/proposals.test.ts`: body limits per kind
  (400 `PAYLOAD_INVALID`), per-kind rules, text splitting, transcript parsing.
- `src/server/console/knowledge/f2-cli.test.ts`: over-limit body 400, over the
  route cap 413, malformed id 404, bad `since` 400.
- `src/server/console/knowledge/f2.db.test.ts`: gap dedupe per installation,
  idempotency, 30-day expiry, forced installation; a non-admin is refused and a
  note approval creates `note:<id>` with tier `approved`; `/faq` publish
  (effective visibility public, anchor stored, `managedBy:"faq"` mark with the
  hash, first capture `approved` with the injected and with the real page
  capture, `knowledge.gap.answered` for the installation); 409
  `faq_site_not_public` and `faq_route_taken`; two concurrent publishes both on
  the page; digest scope; card pages and POSTs; a rejected or approved
  transcript keeps only `body_hash`, and deleting a transcript source's
  content purges its proposal's body.
- `src/server/console/knowledge/capture.db.test.ts`: the tick purges an expired
  proposal's body and gap and transcript bodies 30 days after they closed,
  keeping recent ones and notes.
- `src/server/console/knowledge/proposals.test.ts`: a gap's body is neutralized
  in the view; a purged body reads as empty.
