# Why Local Publish Sync Exists

Publishing without local feedback makes the user's machine lose context about
what it just sent to the web. That is bad for humans and worse for agents: a
future agent would need to rediscover remote state before it could answer basic
questions such as "where is this artifact live?" or "which version did I
publish?"

The local ledger already models artifacts, versions, assets, lineage, and
events. The lowest-friction design is to append publish events and keep a
compact metadata summary, while letting the Console remain authoritative for
hosted state.

We deliberately keep publication separate from artifact lifecycle status.
`completed` means the local content finished generating. `published` means a
remote mapping was created. Mixing those states would break artifact generation
flows and make failed publishes look like failed content.

The design also accepts future drift. Remote releases can change through the
Console UI, automations, another CLI, or GitHub integration. Local state is
therefore last-known unless refreshed from the Console.
