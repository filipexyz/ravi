---
id: console/pages/connectors
mode: why
---

# Why Pages Get A Host-Bridge Catalog

Agents that build Ravi Pages need one way to call Ravi and third-party APIs
from a published Page without turning the Page into a privileged backend.

Three existing pieces are close but not enough:

- **OAuth connectors** (`console/connectors`) already hide Google tokens in
  the `link.ravi.so` vault. They assume a CLI or Console actor and a
  connection owned by that person. They do not give a Page a same-origin exec
  surface, and they must never run as the publisher while a stranger views
  the Page.
- **Action registry** (`console/action-registry`) is the Console HTTP/SDK
  source of truth. Dumping it into Page JS would teach agents every
  internal route and auth envelope. Pages need a small, versioned tool
  list.
- **Private Pages sessions** (`console/pages/private-auth`) already prove
  who the viewer is on `*.ravi.page`. That is the correct identity for
  "list my Pages". Inventing "Connect Ravi" OAuth would fake a second login
  and put Ravi tokens where they do not belong.

The Claude Code Artifacts + MCP pattern fits: the author allowlists tools
at publish; the host mediates calls at view time; the viewer’s credentials
are used; the artifact never sees tokens; schemas are the contract.

Platform actions (`providerId: ravi`) reuse helpers we already have
(`listPageSitesForProject`) instead of wrapping Console in OAuth. External
actions keep the existing vault. One catalog, two dispatch paths, same
allowlist and host bridge.

This WHY does not change token custody: oauth plaintext still never leaves
the connector Worker. Pages only add a viewer-scoped front door.

`ravi.pages.theme.get` is always allowlisted because the page kit, not the
agent, calls it: a private page follows its organization's theme without the
agent having to remember an id, and the answer is only presentation (CSS the
page already carries a snapshot of), resolved for the site's own project.
