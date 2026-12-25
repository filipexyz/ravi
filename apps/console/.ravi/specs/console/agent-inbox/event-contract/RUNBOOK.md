---
id: console/agent-inbox/event-contract
mode: runbook
---

# Runbook

## Designing A New Event Type

1. Choose a Ravi-owned dotted `eventType`.
2. Pick one category and severity.
3. Set sensitivity before choosing payload fields.
4. Define a deterministic `dedupeKey`.
5. Add source mapping tests.
6. Verify the payload does not include raw provider or secret material.
7. Add a trigger example if the event is meant for automation.

## Debugging Trigger Filters

Use the canonical NATS event shape. Current Ravi trigger filters can reference:

```text
data.eventType
data.category
data.severity
data.organization.slug
data.project.slug
data.target.type
data.target.ref
```

If a filter needs provider-specific fields, add a safe normalized field first
instead of depending on raw provider payload.

## Redaction Review

For any payload with `customer_data`, `secret_adjacent`, or `restricted`
sensitivity, review:

- whether the same information appears in Console UI;
- whether it would be safe inside an agent prompt;
- whether it can be replaced by a Console link;
- whether Mail or Pages specs impose stricter rules.
