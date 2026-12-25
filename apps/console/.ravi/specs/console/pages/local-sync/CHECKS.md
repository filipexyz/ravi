# Checks

- Publish a local artifact and confirm `ravi artifacts events <id> --json`
  contains a `published` event.
- Confirm `ravi artifacts show <id> --json` exposes enough metadata or events
  to identify the remote URL, artifact version, publish, release, and route.
- Confirm artifact `status` does not change to `published`.
- Confirm a directory publish still succeeds without attempting local ledger
  sync.
- Confirm a failed publish does not record upload secrets, signed URLs, tokens,
  cookies, or R2 credentials.
- Confirm repeated publishes to different routes create separate local events.
- Confirm publish with an explicit local artifact version records that selected
  local version, not just the latest version.
