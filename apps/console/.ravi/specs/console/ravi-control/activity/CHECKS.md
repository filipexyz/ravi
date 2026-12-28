---
id: console/ravi-control/activity
mode: checks
---

# Ravi Control Activity Checks

- Every mutation correlates actor, organization, installation, resource,
  operation, policy decision, adapter, local decision, approval, and outcome.
- Activity groups operation phases and does not flood users with transport or
  provider events.
- Audit corrections append and cannot rewrite security history.
- Search, filters, counts, deep links, and export enforce the same resource
  scope as the underlying action.
- Safe records contain no message/prompt content, tool arguments/results,
  files, credentials, tokens, keys, contexts, endpoints, secrets, or raw
  provider/local payloads.
- Content is fetched only through its independently authorized encrypted
  surface.
- Metrics/traces use bounded low-cardinality labels and expose phase latency,
  denials, approvals, lag, reconnect, drift, outcomes, and revocation SLO.
- Sentry/log regressions verify that secret-shaped and content-shaped material
  is absent.
- An authorized explain view can answer who requested what, why both boundaries
  allowed/denied it, and what actually happened.
