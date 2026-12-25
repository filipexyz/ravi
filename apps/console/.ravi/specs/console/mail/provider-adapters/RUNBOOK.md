# Runbook

## Add Provider Adapter

1. Define capability matrix.
2. Define provider credential shape and secret storage.
3. Define inbound event normalization.
4. Define outbound send normalization.
5. Define delivery/bounce/suppression normalization.
6. Define cost dimensions.
7. Add tests proving provider payloads do not leak into public APIs.

## Debug Provider Failure

1. Locate the Ravi mail event by organization/mailbox/message.
2. Inspect internal provider evidence by hash/ref.
3. Check adapter capability limits.
4. Check provider auth/domain status.
5. Check queue/DLQ for retryable failures.
6. Surface only Ravi-safe status to user-facing APIs.
