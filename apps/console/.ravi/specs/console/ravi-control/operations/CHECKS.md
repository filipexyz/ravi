---
id: console/ravi-control/operations
mode: checks
---

# Ravi Control Operations Checks

- Every mutation creates one durable, idempotent, actor/resource-scoped
  operation before side effects.
- State transitions are monotonic and terminal operations do not reopen.
- Desired/observed state is separate from imperative chat/control operations.
- Claim lease renewal prevents duplicate workers; abandoned claims recover.
- Duplicate delivery, nonce replay, wrong scope, stale policy, and expired
  grants cannot repeat an action.
- Console and local decisions plus approval evidence exist for every mutation.
- Transport acknowledgement is never represented as operation success.
- Private SDK and relay adapters produce equivalent product/audit states.
- Destructive and secret-bearing operations use dedicated confirmation and
  approval flows; no browser alert or generic SDK escape hatch exists.
- Backup/restore verifies identity and canonical data continuity.
- Delete proves runtime, process, network, disk, credential, capacity, and
  product cleanup before success.
- Safe failures expose phase, code, age, retryability, operation reference, and
  next action without private infrastructure or secrets.
