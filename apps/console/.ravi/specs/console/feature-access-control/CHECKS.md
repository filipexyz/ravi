# Console Feature Access Control Checks

- `console.internal_control` is disabled for an owner unless an active
  entitlement enables it.
- `console.bugs_ops` MUST NOT appear in the organization feature catalog.
  Platform bug-ops is gated by the Ravi platform-operator mirror.
- An active entitlement with `enabled: false` disables a feature even if it is
  normally available by default.
- A role-denied actor receives `authorized=false` and `enabled=false` even when
  the organization has the feature.
- Expired and future entitlements are ignored.
- `GET /api/console/features` returns sanitized feature access data.
- Console API feature guards fail with stable `feature_unavailable` or
  `feature_forbidden` errors before product mutation logic runs.
- Console navigation does not show disabled feature surfaces.
