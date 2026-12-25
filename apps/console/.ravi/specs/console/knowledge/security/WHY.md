---
id: console/knowledge/security
title: "Knowledge Security: Why"
kind: feature
domain: console
capability: knowledge
feature: security
owners:
  - ravi-console
status: draft
---

# Why Knowledge Security Works This Way

- **Live checks, not snapshots.** A snapshot freezes the policy at ingest time.
  A source revoked, a project member removed or a site moved to another
  organization must stop retrieval at once, so every reader checks live rows.
  Snapshots stay as an audit record of what was true at capture.
- **Ids from search, rows from reload.** The index (the `tsvector` columns
  today, something else later) is a candidate generator. Reloading under the
  full prefilter is what makes a stale or racing index harmless.
- **Neutralization on both sides.** Knowledge text reaches agent prompts.
  Hidden format characters, fence tokens, links and tags are the usual carriers
  of prompt injection, and neutralizing on output too covers rows stored before
  a rule existed.
- **No text in runs or citations.** Runs and citations live for 13 months for
  incident response; they need ids and hashes, not copies of private content.
