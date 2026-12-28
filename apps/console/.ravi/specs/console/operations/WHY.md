---
id: console/operations
mode: why
---

# Why one operation registry

- **One list, every agent surface.** The Page chat agent and MCP clients must not drift into two permission models; both call `runOperation` with an actor.
- **The person's rights, not the agent's.** Agents have no rights of their own, so access stays exactly what the person already has in the Console.
- **Writes need an explicit confirm.** Each surface owns its confirmation UX (a card, a two-step MCP call), but the registry refuses any unconfirmed write.
- **Nothing irreversible yet.** Visibility changes, invites and deletes change who sees what or lose data; they stay out until there is a reviewed design for them.
- **Publishing, behind a preview (2026-10-20).** People asked their MCP client to publish a page. A publish is undone by publishing again, and the two-step MCP confirmation shows the route it replaces and who will see it, so `ravi.pages.ship` joins the registry on MCP only. It defaults to private, reuses the page kit and the Pages publish service so a page looks and is gated exactly as one from `ravi pages ship`, and is kept out of the Page chat, where a visitor could steer the agent.
- **The rest of the Console, as the person (2026-10-20).** An MCP client could publish a page but not create the Base it shows, find a view id, read a meeting or answer a run's approval. Each new tool reuses the service the CLI already calls as the person, so access stays what the person has; writes keep the preview. What changes who sees a page, loses data, spends money outside a cloud run budget, or reaches outside the organization (mail) stays out. A Bases view does grant who reads data, but building one is the point of the Bases tools, so a manager does it behind the preview and a cloud run never does. A cloud run gets only what stays inside its project.
- **Single-use confirmations and MCP-only fields (2026-11).** A replayable confirmation let one approval run a write with no idempotency key several times, so the MCP confirmation became single-use. The 2026-07-28 MCP features that depend on the operation (a task for a long call, a page to fix a missing secret, skills on their own surface) are fields of the definition, so the registry stays the one list and the MCP Console mode only reads them.
