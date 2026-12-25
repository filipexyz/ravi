---
id: console/settings
mode: checks
---

# Console Settings Checks

- Save must call the server API; no no-op submit handlers.
- Organization updates must be limited to `owner` and `admin`.
- Organization member add/update/remove must be limited to `owner` and `admin`.
- Admins must not grant owner access or change existing owner memberships.
- Member removal and owner demotion must refuse leaving the organization without an active owner.
- Member mutations must use the current session organization, not an organization ref from the client body.
- Adding a member by email may create an audited Ravi user stub but must not create provider credentials.
- Removed organization memberships must not appear in the Settings member list.
- Project updates must require organization admin/owner or project admin.
- Slug rejection must use the same public `slug_unavailable` response for validation and conflicts.
- Organization slug changes must not fork auth into fallback workspaces.
- WorkOS sessions without provider organization context must resolve one real active organization or require explicit selection.
- Explicit organization selection must be membership-checked and persisted in an http-only Console cookie.
- Server-rendered Console pages resolve workspace through the organization in their URL (`/<org>/...`); internal browser APIs through the `x-ravi-org` header the page sends, then the selected organization cookie, before falling back to selection-required behavior.
- Missing or ambiguous organization context must return `organization_selection_required`, not a generic 500.
- Successful updates must write audit events with safe before/after fields.
- UI query invalidation must refresh settings, organization/project summaries, and affected lists.
