---
id: console/pages/chat
mode: why
---

# Why Page Chat works this way

- **It acts as the viewer.** The agent operates the site with the viewer's own
  session, so it can never see or change more than the person could by hand.
- **Guests only on marked routes (D6).** People outside the organization may
  talk to Page Chat only where the organization approved the page's text for
  page viewers in the browser. The mark pins one document version (D3), so a
  later edit is not served to visitors until someone re-approves it.
- **Excerpts, not the whole site (D5).** The model gets short excerpts of
  marked routes through `ravi.knowledge.search`, quoted as untrusted text, and
  the visitor's words are not stored.
- **Per-visitor limits.** Every limit counts per `viewerUserId`; a guest's day
  is capped at 15 minutes so an open link cannot drain the organization's
  budget.
