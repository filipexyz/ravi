---
id: console/action-registry/current-api-inventory
title: "Current Console API Inventory"
kind: feature
domain: console
capability: action-registry
feature: current-api-inventory
capabilities:
  - api
  - inventory
  - migration
  - projections
tags:
  - console
  - action-registry
  - api-inventory
  - migration
owners:
  - ravi-console
status: draft
normative: false
---

# Current Console API Inventory

## Snapshot

This is a 2026-06-09 inventory of the v0 Console API surface in `src/app/api`.

Observed shape:

- 43 `route.ts` files;
- 59 exported HTTP method handlers;
- 17 `/api/cli/**` route files;
- 2 `/api/console/**` route files;
- 23 `/api/internal/**` route files;
- 1 `/api/pages/**` route file.

The inventory exists to guide the Console v1 migration into
`console/action-registry` and `console/surfaces`.

## Classification Model

Each current endpoint should be classified into one of these v1 migration
classes:

- `action`: product behavior that should become a registered Console action.
- `projection.http.console`: browser-facing Console HTTP projection.
- `projection.http.cli`: local/OSS CLI bridge projection.
- `projection.http.internal-browser`: browser calls Console, Console hides a
  provider/HMAC/backend boundary.
- `projection.http.worker`: trusted worker/edge-to-Console projection.
- `projection.http.provider-webhook`: provider-originated webhook projection.
- `projection.http.bootstrap-admin`: bootstrap/support token projection.
- `projection.form`: form/redirect behavior that should remain explicit but map
  to an action.
- `legacy-adapter`: compatibility route that may remain until clients migrate.
- `manual-boundary`: route that should remain hand-written around a registered
  action because it handles streaming, redirects, provider signatures, cookies,
  auth handshakes, or edge contracts.

## Auth Envelopes Observed

- `console-session`: `getConsoleAuthState()` / `getConsoleApiAuthState()`.
- `console-form`: same-origin form POST plus Console session.
- `cli-session`: `authenticateCliRequest()`.
- `admin-token`: `RAVI_ADMIN_TOKEN` through `authorizeAdminRequest()`.
- `pages-control-token`: Pages Worker/edge control token.
- `mail-control-token`: Ravi Mail Worker/control token.
- `github-webhook-signature`: GitHub webhook signature headers.
- `mcp-hmac`: internal MCP bridge HMAC.

These envelopes should become explicit action metadata in v1.

## Family Summary

### Console Frontdoor

Current files:

- `src/app/api/console/[[...segments]]/route.ts`
- `src/app/api/console/organizations/select/route.ts`
- `src/app/api/pages/auth/start/route.ts`

Current behavior:

- `/api/console/[[...segments]]` is a manual multiplexer for most browser
  reads and mutations.
- Frontend callers live mostly in `src/features/console/queries.ts`.
- Navigation lives in hardcoded arrays in `src/components/shell.tsx`.
- Feature gating is centralized through `consoleFeatureForSegments()` plus
  `assertConsoleFeatureAccess()`, but action ids, input schemas, output schemas,
  TanStack keys, and SDK functions are manual.

v1 direction:

- Convert each logical branch into a registered `console.*` action.
- Generate browser SDK/TanStack helpers from registry metadata.
- Keep the catch-all route only as a transitional generated dispatcher or
  compatibility adapter.
- Move navigation and command palette toward `console/surfaces` discovery.

### CLI Bridge

Current files:

- `/api/cli/auth/*`
- `/api/cli/me`
- `/api/cli/projects*`
- `/api/cli/artifacts/*`
- `/api/cli/inbox/**`
- `/api/cli/mail/**`
- `/api/cli/mcp/**`
- `/api/cli/runtime-traces/**`
- `/api/cli/sync/**`
- `/api/cli/watches/**`
- `/api/cli/link*`
- `/api/cli/internal/control/**`

Current behavior:

- CLI routes already resemble actions: they parse input, enforce scopes, resolve
  workspace, call server services, and return stable CLI errors.
- The pattern is repeated per route instead of generated from action metadata.
- The OSS CLI consumes this surface; policy stays in Console.

v1 direction:

- Keep CLI routes as HTTP projections over registered actions.
- Generate CLI/App manifests where actions opt in.
- Preserve current CLI paths as compatibility aliases until the OSS bridge is
  migrated.

### Internal Browser Wrappers

Current files:

- `/api/internal/connectors/**`
- `/api/internal/mcp/bridges/**`
- `/api/internal/mcp/oauth/approve`
- `/api/internal/channels/**`

Current behavior:

- Browser calls Console with a normal Console session.
- Console verifies feature/resource access.
- Console then calls a provider/worker/backend with HMAC or internal client
  credentials.

v1 direction:

- Model as `projection.http.internal-browser`, not as provider webhooks.
- Generate typed frontend clients where possible.
- Keep HMAC/provider details behind Console-owned services.

### Worker And Provider Boundaries

Current files:

- `/api/internal/pages/resolve`
- `/api/internal/pages/auth/claim`
- `/api/internal/mail/routes/resolve`
- `/api/internal/mail/messages/ingest`
- `/api/internal/usage/events`
- `/api/internal/watches/github/webhook`
- `/api/internal/mcp/events/ingest`

Current behavior:

- These routes are intentionally public to the WorkOS middleware but protected
  by control tokens, HMAC, or provider signatures.
- They perform edge/provider contracts, ingest events, and sometimes schedule
  follow-up repairs.

v1 direction:

- Register the underlying action metadata for inventory, audit, observability,
  and docs.
- Keep route wrappers manual where request verification, edge response shape,
  or webhook signature handling is protocol-specific.
- Exclude these actions from user-facing SDK/tool discovery unless explicitly
  marked internal/operator.

### Bootstrap Admin

Current files:

- `/api/internal/admin/**`

Current behavior:

- Protected by `RAVI_ADMIN_TOKEN`.
- Used for support/bootstrap operations such as diagnosis, org creation,
  membership upsert/remove, and entitlement grants.

v1 direction:

- Keep as bootstrap/admin projection.
- Long-term operator UX should use internal-control actions with explicit
  operator capabilities and audit, not broad admin token usage.

## Console Frontdoor Inventory

| Current route | Method | Candidate action id | v1 projection | Notes |
| --- | --- | --- | --- | --- |
| `/api/console/organization` | GET | `console.organization.current.get` | `projection.http.console` | Workspace/current org read. |
| `/api/console/organizations` | GET | `console.organizations.list` | `projection.http.console` | Also used when org selection is required. |
| `/api/console/organizations/select` | POST | `console.organization.select` | `projection.form` | Same-origin form redirect and cookie update; keep wrapper explicit. |
| `/api/console/features` | GET | `console.features.resolve` | `projection.http.console` | Should feed surfaces/tool discovery. |
| `/api/console/projects` | GET | `console.projects.list` | `projection.http.console` | Frontend query. |
| `/api/console/projects` | POST | `console.projects.create` | `projection.http.console` | May also create default Pages site. |
| `/api/console/projects/:projectRef` | GET | `console.projects.show` | `projection.http.console` | Project read. |
| `/api/console/projects/:projectRef/artifacts` | GET | `console.artifacts.list` | `projection.http.console` | Project-scoped artifacts. |
| `/api/console/artifacts/:artifactRef` | GET | `console.artifacts.show` | `projection.http.console` | Artifact read. |
| `/api/console/artifacts/:artifactRef/versions` | GET | `console.artifacts.versions.list` | `projection.http.console` | Artifact versions. |
| `/api/console/projects/:projectRef/pages` | GET | `console.pages.sites.list` | `projection.http.console` | Project Pages sites. |
| `/api/console/projects/:projectRef/pages` | POST | `console.pages.sites.create` | `projection.http.console` | Create site. |
| `/api/console/projects/:projectRef/pages/:siteRef` | GET | `console.pages.sites.show` | `projection.http.console` | Site detail. |
| `/api/console/pages/upload-sessions` | POST | `console.pages.upload-sessions.create` | `projection.http.console` | Browser upload session. |
| `/api/console/pages/upload-sessions/:id/finalize` | POST | `console.pages.upload-sessions.finalize` | `projection.http.console` | Finalize upload. |
| `/api/console/pages/publishes` | POST | `console.pages.publishes.create` | `projection.http.console` | Create release/publish. |
| `/api/console/pages/publishes/:publishId` | GET | `console.pages.publishes.show` | `projection.http.console` | Publish result read. |
| `/api/console/pages/sites/:siteRef/releases` | POST | `console.pages.sites.releases.create` | `projection.http.console` | Create release for existing site. |
| `/api/console/pages/sites/:siteRef/releases/:releaseId/activate` | POST | `console.pages.sites.releases.activate` | `projection.http.console` | Activate release. |
| `/api/pages/auth/start?returnTo=` | GET | `console.pages.private-auth.start` | `manual-boundary` | Redirect flow; validates return target and creates claim code. Browser failures render HTML; JSON clients get `pages_access_denied` or `invalid_return_to`. |
| `/api/console/projects/:projectRef/mail` | GET | `console.mail.overview.get` | `projection.http.console` | Project mail overview. |
| `/api/console/mail` | GET | `console.mail.overview.get` | `projection.http.console` | Org mail overview. |
| `/api/console/mail/domains` | POST | `console.mail.domains.create` | `projection.http.console` | Should be reviewed now that custom mail domains were rolled back. |
| `/api/console/mail/mailboxes` | POST | `console.mail.mailboxes.create` | `projection.http.console` | Org mailbox create. |
| `/api/console/projects/:projectRef/mail/mailboxes` | POST | `console.mail.mailboxes.create` | `projection.http.console` | Project-scoped mailbox create. |
| `/api/console/domains` | GET | `console.domains.claims.list` | `projection.http.console` | Domain claims and product bindings. |
| `/api/console/domains/claims` | POST | `console.domains.claims.create` | `projection.http.console` | Ownership claim. |
| `/api/console/domains/claims/:claimId/verify` | POST | `console.domains.claims.verify` | `projection.http.console` | DNS verification. |
| `/api/console/domains/claims/:claimId/bindings` | POST | `console.domains.bindings.create` | `projection.http.console` | Product binding, currently Pages. |
| `/api/console/domains/bindings/:bindingId/check` | POST | `console.domains.bindings.check` | `projection.http.console` | Provider/DNS check. |
| `/api/console/projects/:projectRef/github-app` | GET | `console.github-app.config.get` | `projection.http.console` | The organization's GitHub installations, as a project uses them. |
| `/api/console/github` | GET | `console.github.config.get` | `projection.http.console` | Linked installations, and those the signed-in GitHub user can link. |
| `/api/console/github/connect` | GET | `console.github.sign-in.start` | `manual-boundary` | Redirects to GitHub sign-in for the Ravi app. |
| `/api/console/github/install` | GET | `console.github.install.start` | `manual-boundary` | Redirects to the app's install page. |
| `/api/console/github/installations` | POST | `console.github.installations.link` | `projection.http.console` | Link an installation GitHub lists for the signed-in user. |
| `/api/console/github/installations/:connectionId` | DELETE | `console.github.installations.unlink` | `projection.http.console` | Unlink from the organization. |
| `/api/console/events?projectId=` | GET | `console.audit.events.list` | `projection.http.console` | Org/project audit read. |
| `/api/console/runs` | GET | `console.runtime-runs.list` | `projection.http.console` | Org runtime runs. |
| `/api/console/projects/:projectRef/runs` | GET | `console.runtime-runs.list` | `projection.http.console` | Project runtime runs. |
| `/api/console/runs/:traceSessionId` | GET | `console.runtime-runs.show` | `projection.http.console` | Runtime trace detail. |
| `/api/console/billing` | GET | `console.billing.summary.get` | `projection.http.console` | Billing placeholder/read. |
| `/api/console/settings` | GET | `console.settings.get` | `projection.http.console` | Org/project settings by query. |
| `/api/console/settings` | POST | `console.settings.update` | `projection.http.console` | Org/project settings mutation. |
| `/api/console/settings/members/upsert` | POST | `console.org.members.upsert` | `projection.http.console` | Owner/admin member management. |
| `/api/console/settings/members/remove` | POST | `console.org.members.remove` | `projection.http.console` | Owner/admin member removal. |

## CLI Bridge Inventory

| Current route | Method | Candidate action id | v1 projection | Notes |
| --- | --- | --- | --- | --- |
| `/api/cli/auth/config` | GET | `console.cli-auth.config.get` | `projection.http.cli` | Public config, rate-limited. |
| `/api/cli/auth/exchange` | POST | `console.cli-auth.exchange` | `projection.http.cli` | Auth code/token exchange. |
| `/api/cli/auth/refresh` | POST | `console.cli-auth.refresh` | `projection.http.cli` | Token refresh. |
| `/api/cli/auth/logout` | POST | `console.cli-auth.logout` | `projection.http.cli` | Token/session revoke. |
| `/api/cli/me` | GET | `console.cli-auth.me` | `projection.http.cli` | Current CLI identity. |
| `/api/cli/link` | POST | `console.ravi-link.upsert` | `projection.http.cli` | Self-only actor binding upsert. |
| `/api/cli/link` | GET | `console.ravi-link.resolve` | `projection.http.cli` | Resolve by contact or console user. |
| `/api/cli/link` | DELETE | `console.ravi-link.unlink` | `projection.http.cli` | Revoke binding; query or JSON body. |
| `/api/cli/link/unlink` | POST | `console.ravi-link.unlink` | `projection.http.cli` | Alias of DELETE unlink. |
| `/api/cli/projects` | GET | `console.projects.list` | `projection.http.cli` | Alias/projection of project list. |
| `/api/cli/projects` | POST | `console.projects.create` | `projection.http.cli` | Requires `console.projects.link`. |
| `/api/cli/projects/:projectRef/pages` | GET | `console.pages.sites.list` | `projection.http.cli` | CLI projection. |
| `/api/cli/projects/:projectRef/pages` | POST | `console.pages.sites.create` | `projection.http.cli` | CLI projection. |
| `/api/cli/projects/:projectRef/pages` | PATCH | `console.pages.sites.update` | `projection.http.cli` | Repairs edge manifest after visibility change. |
| `/api/cli/projects/:projectRef/pages/visibility` | PATCH | `console.pages.routes.visibility.update` | `projection.http.cli` | Route-only visibility; reuses current release artifacts. |
| `/api/cli/projects/:projectRef/pages/:siteRef/domains` | POST | `console.domains.bindings.create-for-site` | `projection.http.cli` | Bulk hostname binding; optional check. |
| `/api/cli/projects/:projectRef/pages/:siteRef/viewer-assertion-audiences` | GET | `console.pages.viewer-assertion-audiences.list` | `projection.http.cli` | Site-scoped audience list. Requires `console.projects.read`. |
| `/api/cli/projects/:projectRef/pages/:siteRef/viewer-assertion-audiences` | PUT | `console.pages.viewer-assertion-audiences.set` | `projection.http.cli` | Upserts audience and https origins. Requires `console.projects.link`. |
| `/api/cli/projects/:projectRef/pages/:siteRef/viewer-assertion-audiences` | DELETE | `console.pages.viewer-assertion-audiences.remove` | `projection.http.cli` | Removes by `aud` query or JSON body. Requires `console.projects.link`. |
| `/api/cli/artifacts/upload-sessions` | POST | `console.pages.upload-sessions.create` | `projection.http.cli` | CLI publish upload. |
| `/api/cli/artifacts/publish` | POST | `console.pages.publish.dispatch` | `legacy-adapter` | Multiplexes finalize, activate, create based on body shape; split in v1. |
| `/api/cli/inbox/pulse` | GET/HEAD | `console.inbox.pulse.get` | `projection.http.cli` | Supports ETag/freshness. |
| `/api/cli/inbox/subscriptions/global` | PUT | `console.inbox.subscriptions.global.upsert` | `projection.http.cli` | Requires `console.inbox.subscribe`. |
| `/api/cli/inbox/poll` | POST | `console.inbox.poll` | `projection.http.cli` | Requires `console.inbox.deliver`. |
| `/api/cli/inbox/ack` | POST | `console.inbox.ack` | `projection.http.cli` | Requires `console.inbox.ack`. |
| `/api/cli/mail/domains` | GET | `console.mail.domains.list` | `projection.http.cli` | CLI mail read. |
| `/api/cli/mail/domains` | POST | `console.mail.domains.create` | `projection.http.cli` | Managed domains only in current route. |
| `/api/cli/mail/mailboxes` | GET | `console.mail.mailboxes.list` | `projection.http.cli` | Optional domain filter. |
| `/api/cli/mail/mailboxes` | POST | `console.mail.mailboxes.create` | `projection.http.cli` | Creates mailbox and route. |
| `/api/cli/mail/mailboxes/:mailbox` | GET | `console.mail.mailboxes.show` | `projection.http.cli` | Access checked per mailbox. |
| `/api/cli/mail/mailboxes/:mailbox/disable` | POST | `console.mail.mailboxes.disable` | `projection.http.cli` | Safe managed mailbox disable. |
| `/api/cli/mail/messages` | GET | `console.mail.messages.list` | `projection.http.cli` | Requires mailbox query. |
| `/api/cli/mail/messages/:message` | GET | `console.mail.messages.show` | `projection.http.cli` | Metadata only, optional address summaries. |
| `/api/cli/mail/messages/:message/read` | POST | `console.mail.messages.read-payload` | `projection.http.cli` | Decrypts selected payload kind. |
| `/api/cli/mail/messages/:message/attachments` | GET | `console.mail.attachments.list` | `projection.http.cli` | Attachment metadata. |
| `/api/cli/mail/send` | POST | `console.mail.messages.send` | `projection.http.cli` | Outbound compose/encrypt/send. |
| `/api/cli/sync/events` | GET | `console.cloud-sync.events.download` | `projection.http.cli` | Requires domain query and read scope. |
| `/api/cli/sync/events` | POST | `console.cloud-sync.events.upload` | `projection.http.cli` | Requires write scope. |
| `/api/cli/sync/ack` | POST | `console.cloud-sync.events.ack` | `projection.http.cli` | Requires read scope. |
| `/api/cli/runtime-traces/events` | POST | `console.runtime-traces.events.ingest` | `projection.http.cli` | 5 MB body limit. |
| `/api/cli/watches/capabilities` | GET | `console.watches.capabilities.list` | `projection.http.cli` | Provider/event discovery. |
| `/api/cli/watches/providers/github/installations` | GET | `console.watches.github.installations.list` | `projection.http.cli` | GitHub installation discovery. |
| `/api/cli/watches/providers/github/installations/:id/repos` | GET | `console.watches.github.repos.list` | `projection.http.cli` | GitHub repo discovery. |
| `/api/cli/watches` | GET | `console.watches.list` | `projection.http.cli` | Optional project/provider/status filters. |
| `/api/cli/watches` | POST | `console.watches.create` | `projection.http.cli` | Requires write scope. |
| `/api/cli/watches/:watchId` | GET | `console.watches.show` | `projection.http.cli` | Watch read. |
| `/api/cli/watches/:watchId` | PATCH | `console.watches.update` | `projection.http.cli` | Watch update. |
| `/api/cli/watches/:watchId` | DELETE | `console.watches.delete` | `projection.http.cli` | Watch delete. |
| `/api/cli/watches/:watchId/status` | GET | `console.watches.status.get` | `projection.http.cli` | Watch health/status. |
| `/api/cli/watches/:watchId/enable` | POST | `console.watches.enable` | `projection.http.cli` | Enable. |
| `/api/cli/watches/:watchId/disable` | POST | `console.watches.disable` | `projection.http.cli` | Disable. |
| `/api/cli/mcp/bridges` | GET | `console.mcp.bridges.list` | `projection.http.cli` | Requires project query. |
| `/api/cli/mcp/bridges` | POST | `console.mcp.bridges.create` | `projection.http.cli` | CLI bridge create. |
| `/api/cli/mcp/bridges/:bridgeId/revoke` | POST | `console.mcp.bridges.revoke` | `projection.http.cli` | CLI bridge revoke. |
| `/api/cli/internal/control` | GET | `console.internal-control.summary.get` | `projection.http.cli` | Internal operator projection. |
| `/api/cli/internal/control/summary` | GET | `console.internal-control.summary.get` | `projection.http.cli` | Alias. |
| `/api/cli/internal/control/features` | GET | `console.internal-control.features.list` | `projection.http.cli` | Catalog/effective features. |
| `/api/cli/internal/control/orgs` | GET | `console.internal-control.orgs.list` | `projection.http.cli` | Internal org search. |
| `/api/cli/internal/control/orgs/:orgRef` | GET | `console.internal-control.orgs.show` | `projection.http.cli` | Internal org detail. |
| `/api/cli/internal/control/orgs/:orgRef/features` | GET | `console.internal-control.orgs.features.get` | `projection.http.cli` | Feature evaluation. |
| `/api/cli/internal/control/users` | GET | `console.internal-control.users.list` | `projection.http.cli` | Internal user search. |
| `/api/cli/internal/control/users/:userRef` | GET | `console.internal-control.users.show` | `projection.http.cli` | Internal user detail. |

## Internal Browser Wrapper Inventory

| Current route | Method | Candidate action id | v1 projection | Notes |
| --- | --- | --- | --- | --- |
| `/api/internal/connectors/list` | GET | `console.connectors.connections.list` | `projection.http.internal-browser` | Console session; hides connectors Worker HMAC. |
| `/api/internal/connectors/connect/start` | POST | `console.connectors.connect.start` | `projection.http.internal-browser` | Returns provider connect URL. |
| `/api/internal/connectors/revoke/:id` | POST | `console.connectors.connections.revoke` | `projection.http.internal-browser` | Revoke connection. |
| `/api/internal/connectors/step-up/mint` | POST | `console.connectors.step-up.mint` | `manual-boundary` | Password reauth; returns plaintext step-up token once. |
| `/api/internal/mcp/bridges/list` | POST | `console.mcp.bridges.list` | `projection.http.internal-browser` | Project-scoped bridge list. |
| `/api/internal/mcp/bridges/detail` | POST | `console.mcp.bridges.show` | `projection.http.internal-browser` | Project/resource checked. |
| `/api/internal/mcp/bridges/create` | POST | `console.mcp.bridges.create` | `projection.http.internal-browser` | Returns bridge token once. |
| `/api/internal/mcp/bridges/revoke` | POST | `console.mcp.bridges.revoke` | `projection.http.internal-browser` | Revoke bridge. |
| `/api/internal/mcp/oauth/approve` | POST | `console.mcp.oauth.approve` | `manual-boundary` | OAuth consent redirect assembly. |
| `/api/internal/channels/hosts/health` | GET/POST | `console.channels.hosts.health` | `projection.http.internal-browser` | Admin roles only. |
| `/api/internal/channels/whatsapp/instances` | GET | `console.channels.whatsapp.instances.list` | `projection.http.internal-browser` | Admin roles only. |
| `/api/internal/channels/whatsapp/instances` | POST | `console.channels.whatsapp.instances.create` | `projection.http.internal-browser` | Requires idempotency. |
| `/api/internal/channels/whatsapp/instances/:id` | GET | `console.channels.whatsapp.instances.show` | `projection.http.internal-browser` | Instance detail. |
| `/api/internal/channels/whatsapp/instances/:id` | DELETE | `console.channels.whatsapp.instances.delete` | `projection.http.internal-browser` | Destructive action. |
| `/api/internal/channels/whatsapp/instances/:id/qr` | GET/POST | `console.channels.whatsapp.instances.qr` | `projection.http.internal-browser` | No-store QR response. |
| `/api/internal/channels/whatsapp/instances/:id/pair` | POST | `console.channels.whatsapp.instances.pair` | `projection.http.internal-browser` | Pair phone. |
| `/api/internal/channels/whatsapp/instances/:id/:action` | POST | `console.channels.whatsapp.instances.command` | `projection.http.internal-browser` | connect/disconnect/restart/logout/rotate-key/disable/delete. |

## Worker, Provider, And Bootstrap Inventory

| Current route | Method | Candidate action id | v1 projection | Notes |
| --- | --- | --- | --- | --- |
| `/api/internal/pages/resolve` | POST | `console.pages.edge.resolve` | `projection.http.worker` | Pages edge control token; response shape is Worker contract. |
| `/api/internal/pages/auth/claim` | POST | `console.pages.private-auth.claim` | `projection.http.worker` | Consumes claim code and returns Pages session cookie instructions. |
| `/api/internal/mail/routes/resolve` | POST | `console.mail.routes.resolve` | `projection.http.worker` | Mail worker route lookup. |
| `/api/internal/mail/messages/ingest` | POST | `console.mail.messages.ingest` | `projection.http.worker` | Ingest encrypted inbound mail and emit inbox item hook. |
| `/api/internal/usage/events` | POST | `console.usage.events.ingest` | `projection.http.worker` | Pages/control usage metering ingest. |
| `/api/internal/watches/github/webhook` | POST | `console.watches.github.webhook.ingest` | `projection.http.provider-webhook` | GitHub signature verification. |
| `/api/internal/mcp/events/ingest` | POST | `console.mcp.events.ingest` | `projection.http.worker` | MCP HMAC event ingest. |
| `/api/internal/admin/diagnose` | GET | `console.admin.diagnose-user` | `projection.http.bootstrap-admin` | Admin token; audit-safe hash. |
| `/api/internal/admin/entitlements/grant` | POST | `console.admin.entitlements.grant` | `projection.http.bootstrap-admin` | Bootstrap entitlement grant. |
| `/api/internal/admin/organizations/create` | POST | `console.admin.organizations.create` | `projection.http.bootstrap-admin` | Bootstrap org create/upsert owner. |
| `/api/internal/admin/organizations/members/upsert` | POST | `console.admin.org-members.upsert` | `projection.http.bootstrap-admin` | Bootstrap member upsert. |
| `/api/internal/admin/organizations/members/remove` | POST | `console.admin.org-members.remove` | `projection.http.bootstrap-admin` | Bootstrap member removal. |

## Frontend Call Sites

Current main call sites:

- `src/features/console/queries.ts`: manual typed fetchers and TanStack hooks for
  `/api/console/**`.
- `src/components/shell.tsx`: hardcoded organization/project navigation filtered
  only by feature access.
- `src/app/(console)/p/[projectId]/connectors/connectors-panel.tsx`: manual
  fetches to `/api/internal/connectors/**`.
- `src/app/(console)/p/[projectId]/bridges/bridges-panel.tsx`: manual fetches to
  `/api/internal/mcp/bridges/**`.
- `src/app/(console)/mcp/authorize/consent-form.tsx`: manual fetch to
  `/api/internal/mcp/oauth/approve`.
- `src/app/(console)/org/channels/channels-panel.tsx`: manual fetches to
  `/api/internal/channels/**`.
- `src/app/connectors/step-up/step-up-panel.tsx`: manual fetch to
  `/api/internal/connectors/step-up/mint`.

v1 should replace these manual fetchers with generated SDK/TanStack helpers
where the action is not a protocol-specific manual boundary.

## Manual Migration Risks

- `/api/console/[[...segments]]` concentrates many unrelated actions in one
  hand-written router.
- `/api/cli/artifacts/publish` dispatches multiple actions from body shape; v1
  should split it into explicit action ids while preserving the old route as an
  adapter.
- `/api/internal` is semantically overloaded: some routes are worker/internal
  token routes, while others are browser-session wrappers around internal
  provider clients.
- Public auth allowlisting in `src/lib/auth/public-paths.ts` must stay aligned
  with auth-envelope metadata.
- Feature access is coarse and should be composed with action-level capability
  metadata rather than used as the only action contract.
- TanStack query keys are manual and can drift from backend route semantics.
- Internal-control app metadata is hand-written and should eventually be
  generated from action/tool projection metadata.

## Recommended Migration Order

1. Build a read-only action registry snapshot with static metadata and no route
   generation.
2. Register `/api/console/**` read actions first because they feed most UI
   state.
3. Generate SDK/TanStack helpers for registered read actions while keeping
   existing routes.
4. Register safe `/api/console/**` mutations and generate mutation helpers.
5. Register CLI bridge actions and emit a CLI/App manifest snapshot for
   inspection.
6. Register internal-browser actions for connectors, MCP bridges, and channels.
7. Register worker/provider/bootstrap actions only for inventory, audit, and
   docs; keep protocol wrappers manual.
8. Replace hardcoded shell nav and command palette candidates with
   `console/surfaces` tool discovery.
