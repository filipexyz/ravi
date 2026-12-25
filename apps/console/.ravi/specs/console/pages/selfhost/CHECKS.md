# Single-installation Pages checks

- Run the Worker and selfhost adapter suites; no provider credentials required.
- Prove publish and old-release activation reject incompatible grants before
  changing the active release. Explicit empty vs absent snapshots are distinct;
  equal effective grants and multiple paths remain valid. Repeat after restart
  with the real Postgres/S3 stack in staging.
- Connector metadata for a legacy incompatible release fails closed, never union.
- Claim for host A cannot be consumed at B. A session minted for A cannot be
  reused at B, even when both hosts resolve to the same site alias.
- Browser fixture with explicit TLS SPKI verifies host-only HttpOnly cookies,
  inability to read B from hostile A, rejected cross-origin bridge POST, no
  reflected CORS credentials and origin-keyed clusters. This fixture is NOT the
  real IdP/DB/Executor deployment acceptance; coordinator must repeat end-to-end.
- Real voice provider remains NOT VALIDATED without explicitly authorized
  OpenAI realtime credential. DeepSeek text is separate.
