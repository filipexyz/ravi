# Runbook

## Inspect Local Publish State

```bash
ravi artifacts show art_... --json
ravi artifacts events art_... --json
```

Look for `published`, `publish_failed`, `publish_synced`, or related events.

## Diagnose Missing Local Publish State

1. Confirm the publish source was a local artifact id, not only a directory or
   file path.
2. Confirm Console finalization succeeded.
3. Confirm the CLI received remote artifact/version/publish/release metadata.
4. Confirm local event persistence did not fail after remote publish completion.
5. If local persistence failed, remote publish remains valid; rerun future
   refresh/sync once available.

## Diagnose Stale Local State

1. Treat local metadata as last-known.
2. Query Console for the current site/release/route state.
3. Append a sync/drift event locally when a refresh operation exists.
4. Do not edit old local publish events.
