---
id: console/ravi-control/workspace
mode: checks
---

# Ravi Control Workspace Checks

- `/org/control` resolves the active organization before loading data.
- Organization changes clear installation and project-scoped selection.
- The top-level navigation contains only Overview, Chat, Agents, Operations,
  Connections, Access, and Activity.
- Project filters narrow results and never broaden organization authority.
- Hidden installation ids do not leak through deep links, search, counts,
  activity, or errors.
- Runtime detail is in Overview; capability detail is in Agents; audit is
  presented as Activity.
- Offline/stale/degraded/incompatible/denied/approval/error states are distinct
  and include safe age or next action.
- No accepted operation is called successful before terminal local evidence.
- Desktop and mobile visual tests cover the longest labels, empty states,
  active turn, pending approval, and operation failure without overlap.
- Keyboard and screen-reader checks cover installation switching, navigation,
  chat submission, interrupt, approval, destructive confirmation, and tables.

## Focused Validation

```bash
bun test src/server/console/ravi-control-workspace.test.ts
bun run typecheck
bun run lint
bun run build
```

- `GET /api/console/organizations/current/control/installations` returns only
  installations from projects visible to the active organization actor.
- Legacy `/p/:projectRef/ravis` links redirect into `/org/control` with a
  narrowing project filter.
- Overview, Chat, Operations, and Activity render real durable projections in
  the first slice. Agents, Connections, and Access remain visibly planned and
  disabled until their verified contracts exist.
- Chat renders only canonical messages; command events, tool progress, and
  controller logs never become synthetic conversation bubbles.
