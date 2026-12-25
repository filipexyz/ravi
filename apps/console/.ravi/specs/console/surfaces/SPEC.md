---
id: console/surfaces
title: "Console Surfaces And Tool Discovery"
kind: capability
domain: console
capability: surfaces
capabilities:
  - hosts
  - navigation
  - tools
  - feature-access
  - action-registry
  - workspaces
tags:
  - console
  - surfaces
  - tools
  - jarvis
  - navigation
owners:
  - ravi-console
status: draft
normative: true
---

# Console Surfaces And Tool Discovery

## Intent

Ravi Console MUST support multiple Console experiences from the same platform
without hardcoding navigation and tools per page.

The active URL/host should help determine what functionality is visible and
which tools are available to the current user.

Examples:

- `console.ravi.bot` exposes the default Ravi Console surface.
- an internal/operator host exposes internal control tools only to authorized
  operators.
- a future Jarvis host MAY expose a personal assistant/control-surface
  experience using the same underlying action registry.
- future custom Console hosts MAY expose org-specific or product-specific
  surfaces.

Changing the Console URL MUST be able to change the surface and tool set, but it
MUST NOT bypass organization, role, feature, capability, or resource
authorization.

## Definitions

A Console surface is a named experience resolved from request context.

A surface includes:

- stable surface id;
- allowed hostnames or hostname patterns;
- default product area;
- navigation projection policy;
- action/tool visibility policy;
- allowed auth envelopes;
- branding/persona hints when applicable;
- resource context resolver for URL paths;
- fallback and not-found behavior.

Examples of surface ids:

- `console.default`
- `console.internal`
- `console.jarvis`
- `console.pages-site-admin`

## Surface Resolution

Every authenticated Console request SHOULD resolve a surface from:

- request hostname;
- request path;
- current user;
- selected organization;
- resource references in the URL;
- feature access and entitlements;
- optional explicit surface config.

Surface resolution MUST be deterministic and auditable.

Hostnames MUST be matched through a canonical allowlist/configuration layer. The
Console MUST NOT infer privileged surfaces from arbitrary hostnames.

If a hostname is unknown, the request SHOULD resolve to a safe default or a
not-found-equivalent response. It MUST NOT expose internal surface metadata.

## Tool Discovery

Console MUST expose a server-side tool discovery contract that returns the
actions available to the actor for the current surface and URL context.

The resolver MUST combine:

- resolved surface;
- actor identity;
- selected organization and membership role;
- central feature access result;
- action registry feature/capability metadata;
- resource/workspace authorization;
- projection visibility rules;
- URL path/resource context.

The response MUST be sanitized and suitable for UI command palettes, agent tool
lists, Ravi Apps, and diagnostics.

Suggested endpoint:

```http
GET /api/console/tools?url=:absoluteOrRelativeUrl
```

Suggested response shape:

```json
{
  "surface": {
    "id": "console.default",
    "label": "Ravi Console"
  },
  "context": {
    "organizationId": "org-id",
    "projectId": "project-id",
    "resourceType": "pages.site",
    "resourceId": "site-id"
  },
  "tools": [
    {
      "id": "console.pages.sites.publish",
      "label": "Publish site",
      "description": "Publish the current Pages site.",
      "kind": "mutation",
      "feature": "console.pages",
      "risk": "medium",
      "requiresConfirmation": true,
      "inputSchema": { "type": "object" },
      "enabled": true,
      "reason": "allowed"
    }
  ]
}
```

The response MUST NOT include hidden internal actions, raw provider payloads,
tokens, cookies, billing internals, or cross-tenant identifiers.

## Navigation Projection

Navigation SHOULD be a projection of the same surface and action/feature
metadata used for tool discovery.

The shell SHOULD avoid hardcoded product nav arrays as the long-term source of
truth. Hardcoded nav MAY remain during migration but SHOULD consume the resolved
surface and feature matrix.

Navigation entries SHOULD declare:

- surface eligibility;
- feature key;
- optional required action ids;
- href template;
- active path matcher;
- icon;
- label;
- visibility reason for diagnostics.

The default Console nav MUST remain compact and user-facing. Internal control,
provider diagnostics, and support tools MUST remain hidden unless explicitly
available on the resolved surface and authorized for the actor.

## Project Context Breadcrumb

Project-scoped Console pages SHOULD expose the selected project directly in the
breadcrumb.

When multiple projects are available, the breadcrumb SHOULD include a compact
project selector so users can switch projects without returning to the project
inventory.

Project switching from a project-scoped breadcrumb MUST preserve only safe
section-level routes, such as overview, Pages, Mail, GitHub, Connectors, MCP
Bridges, Runs, Artifacts, Audit, and Settings. It MUST NOT preserve
resource-specific ids such as artifact ids, page site ids, or provider resource
ids when switching to another project.

The breadcrumb label and sidebar label SHOULD use the same project identity and
the same section names where possible.

## URL Context

The surface resolver SHOULD identify resource context from URL patterns.

Examples:

- `/projects/:projectId` resolves project context.
- `/projects/:projectId/pages/:siteId` resolves Pages site context.
- `/settings/members` resolves organization settings context.
- internal pages resolve operator context only on internal surfaces.

Resource context is an input to tool discovery. A tool MAY be visible globally,
visible only for a resource type, or hidden when the required resource cannot be
resolved.

## Jarvis Surface

A Jarvis-style Console surface MAY expose a different control model over the
same action registry.

It MAY prioritize:

- assistant/tool palette;
- current user tasks;
- personal/org context;
- cross-product actions;
- natural-language tool selection;
- high-signal operational views.

It MUST still enforce:

- authenticated user identity;
- selected or inferred organization;
- feature access;
- fine-grained capabilities;
- resource-level authorization;
- mutation confirmation policy;
- audit for sensitive reads/mutations.

Jarvis MUST NOT get privileged access merely because it is a different host or
persona.

## Custom Console Hosts

Future custom Console hosts MAY bind an organization, product, or surface to a
customer-owned hostname.

Custom Console host binding MUST require:

- explicit ownership verification;
- explicit org or product binding;
- surface allowlist;
- safe fallback if the binding is inactive;
- no cross-tenant leakage on unknown hostnames.

Custom Console hosts MUST be separate from Ravi Pages public site hosting unless
a spec explicitly bridges the two.

## Invariants

- Host/surface selection MUST NOT grant authorization by itself.
- Tool discovery MUST be computed server-side.
- UI command palettes and navigation SHOULD consume the same discovery and
  feature/action metadata.
- Hidden/internal tools MUST remain undiscoverable to unauthorized actors.
- All tool ids MUST map to registered Console actions.
- A user changing URL or host MUST never gain access to actions outside their
  organization, role, feature entitlements, capabilities, or resource grants.
