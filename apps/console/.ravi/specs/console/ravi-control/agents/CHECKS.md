---
id: console/ravi-control/agents
mode: checks
---

# Ravi Control Agents Checks

- Snapshot signature, installation binding, registry version, monotonic
  version, age, and compatibility are verified before use.
- Console never renders an operation absent from the verified snapshot.
- The actor sees only permitted agents and effective capabilities.
- Local Ravi rechecks every invocation regardless of Console projection.
- Hidden operations and resources do not leak through schemas, search, counts,
  autocomplete, activity, or errors.
- Snapshot and browser data contain no credentials, prompts, raw agent
  instructions, private paths, tool arguments, files, or secret values.
- Ravi App composition preserves app/version/provenance and permission source.
- Incompatible or stale installations show actionable upgrade guidance.
- Agent mutations use governed operations, idempotency, risk, approval, and
  terminal evidence; there is no arbitrary SDK/tool/shell escape hatch.
