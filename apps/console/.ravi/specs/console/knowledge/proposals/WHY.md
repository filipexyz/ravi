---
id: console/knowledge/proposals
title: "Knowledge Proposals: Why"
kind: feature
domain: console
capability: knowledge
feature: proposals
owners:
  - ravi-console
status: draft
---

# Why Proposals and /faq Work This Way

- **Agents propose, people decide.** A note approved here outranks what anyone
  said in a meeting. Only a signed-in project admin can create that trust.
- **Dedupe per installation.** `knowledge.gap.answered` goes to the
  installation that sent the gap; merging two installations' gaps would leave
  the second one's contacts without an answer.
- **/faq is public.** Clients get a link in their chat and must be able to open
  it. A public route on a private site stays private, so the writer refuses
  instead of sending a link nobody can open.
- **Render under a lock, from the database.** Two Publish clicks at once would
  each render "approved gaps plus mine" and the last release would drop the
  other answer. A session lock on its own connection serializes them.
- **Approved only by hash.** Anyone with publish rights can ship `--route /faq`;
  only the HTML the Console rendered is captured as `approved`.
- **Never overwrite a user's /faq.** The project's own page wins; the card says
  so.
