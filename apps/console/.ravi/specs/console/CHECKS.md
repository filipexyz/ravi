---
id: console
mode: checks
---

# Console Checks

Before implementing Console features, verify:

- No closed platform spec was added to `ravi.bot`.
- The feature uses Ravi-owned IDs in domain tables.
- Provider IDs are stored only in provider mapping tables.
- Organization and project boundaries are explicit in queries.
- Agent-initiated actions emit audit events.
- Any public URL behavior is modeled as Pages route/domain state, not as artifact identity.
- Projects may own one Ravi-hosted default Pages host plus many published
  routes; code must not expose arbitrary extra `*.ravi.page` site creation as a
  normal product path.
- New Console API behavior starts from a registered action when practical, not a
  bespoke route/client pair.
- Generated SDK, CLI, app, and tool projections remain derived from action
  metadata where practical.
- URL/host-specific Console behavior goes through surface resolution and does
  not bypass feature, capability, organization, or resource authorization.
