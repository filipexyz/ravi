---
id: console/knowledge/marks
title: "Knowledge Route Marks: Why"
kind: feature
domain: console
capability: knowledge
feature: marks
owners:
  - ravi-console
status: draft
---

# Why Route Marks Work This Way

- **Pinned versions.** Publishing is cheap and done by agents; what clients hear
  must be what a person approved. Pinning the document id means a new release
  never changes what contacts hear until someone re-approves it.
- **Web only.** An agent that can publish could otherwise also widen who hears a
  page. Marks are written from a signed-in browser session by a project admin,
  never through the CLI bearer.
- **`page_routes`, not the release.** Release rows are immutable copies made on
  every publish; a mark there would be lost or forged by the next publish. The
  route row survives releases, and publish strips the reserved key from input.
- **Reported instances only.** A card must not route an org's text to another
  org's installation, or to an instance the daemon never declared for
  knowledge.
- **Ids in inbox items.** The daemon re-syncs its mirror on
  `knowledge.marks.changed`; text would only widen what the event plane stores.
