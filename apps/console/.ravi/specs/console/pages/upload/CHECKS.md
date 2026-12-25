---
id: console/pages/upload
mode: checks
---

# Upload Checks

- Agents know the canonical user-facing content path is `ravi pages publish`,
  not `ravi pages create/update`.
- Upload session creation receives a package manifest before issuing signed
  object-storage URLs.
- Upload policies are scoped to one staging prefix and expire quickly.
- CLI uploads all files before calling finalize.
- Finalize verifies object existence, size, and `sha256` metadata.
- Promotion writes immutable final keys and never exposes staging keys.
- Manifest writes include explicit byte length for S3-compatible storage.
- Multi-file finalize uses capped storage concurrency for verify and promote.
- Internal finalize/storage failures emit safe Sentry/operator telemetry with
  request id, phase, coarse error code, and sanitized provider reason/status.
- Worker route resolution returns final keys only.
- Failed upload/finalize keeps `page_sites.active_release_id` unchanged.
- Production refuses metadata-only storage unless explicitly enabled for dev.
- Public errors stay coarse; provider details go to audit/logs.
