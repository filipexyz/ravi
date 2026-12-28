# Ravi Pages Captures Checks

- Capture requires project write access and resolves project/site/route on the
  server.
- Arbitrary origins and arbitrary R2 keys are rejected by the Worker.
- Public thumbnail capture reaches `ready` and records one ordered image.
- Private thumbnail capture uses a short-lived Pages session and never embeds
  the operator overlay.
- Capture artifact/version/asset rows preserve release and source artifact
  lineage.
- Same idempotency key safely returns the existing capture.
- Provider/storage failures persist a safe terminal failure and do not affect
  the active Page release.
- Published Page projection marks matching thumbnails `current`, older
  thumbnails `stale`, and absent captures `missing`.
- CLI create/status/image endpoints enforce the expected read/write scopes.
- `ravi pages capture --json` returns valid typed JSON and errors actionably for
  unsupported modes.
- Worker Browser Run dry-run/deploy and a remote public capture smoke pass.
- A live CLI publish schedules captures for the host's newest pages after the
  response; a capture failure leaves the publish response and release intact.
- `POST /api/console/projects/:projectRef/pages/thumbnails` answers `403` to
  people without project write access, takes at most 6 route ids, captures a
  page version at most 3 times, retries a failed version only with
  `retry: true`, and reuses a running or ready capture.
- The published Page projection reports `thumbnail.attempt` pending/failed only
  for the version the route serves now, and abandoned captures (pending over
  3 minutes) read as neither. A failed attempt is `retryable` only while the
  version has fewer than 3 attempts, and the screen offers "Try again" only
  then.
- A public page's capture renders without the Pages session and records
  `viewer: "anonymous"`; a private page's capture keeps the session.
- Public HTML served by the Worker carries `og:image`/`twitter:image` pointing
  at `/_ravi/preview/<routeId>/<artifactVersionId>.jpg`, keeps a page's own
  preview image, and private, password, capture and non-UTF-8 responses are
  unchanged.
- The preview endpoint serves an image only for a public route serving that
  version on that host with an anonymous ready capture; a session capture, an
  older version, another host or a page that turned private answer `404`.
