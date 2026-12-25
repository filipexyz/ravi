---
id: console/pages/publish
mode: runbook
---

# Publish Runbook

## Agent-Facing Commands

For Ravi Pages, site management and content upload are deliberately separate:

- `ravi pages list|update|visibility|domains` inspects or adjusts the project
  Pages host. `ravi pages visibility --route` flips one published route
  without uploading files.
- `ravi pages create` is compatibility/repair only; normal product use creates
  the project and publishes routes.
- `ravi pages publish` uploads HTML/assets and creates/activates the Pages
  release through the artifact upload pipeline.

Canonical directory publish:

```bash
ravi pages publish <project-ref> ./site --route / --visibility public --entrypoint index.html
```

Canonical local artifact publish:

```bash
ravi pages publish <project-ref> <artifact-id> --route / --visibility public
```

If a user sends raw HTML, write it into a directory as `index.html`, include
supporting assets beside it, then publish that directory with
`ravi pages publish`.

## Debug Failed Upload Session

1. Check actor permission for project/site publish.
2. Check quota and entitlement decisions.
3. Check whether the upload session expired.
4. Check staging prefix and expected object count.
5. Check object storage provider errors.

## Debug Failed Finalize

1. Inspect upload session status.
2. Validate submitted manifest shape.
3. Compare submitted hashes with staged object hashes.
4. Check path normalization and reserved path rejection.
5. Confirm entrypoint exists.
6. Confirm artifact and artifact version rows were not partially created after
   failure.

## Debug Route Activation

1. Inspect the page publish record.
2. Inspect the created artifact version.
3. Inspect `page_site_releases`.
4. Inspect `page_release_routes`.
5. Confirm active release changed only after all route bindings were valid.
6. Check Worker route resolution for the target host/path.

## Recovery

If an upload session fails before finalization, expire the session and remove or
ignore staging objects.

If finalization creates an artifact version but release activation fails, keep
the artifact version and mark the publish failed with an activation error. The
user can retry activation or publish again.

## Scale Proof For Publication Cost

`scripts/pages-publish-scale-bench.ts` starts its own PostgreSQL (binaries from
`RAVI_PAGES_BENCH_PG_BIN`, a private unix socket in a fresh `/tmp` directory, no
TCP listener), applies the real migrations, seeds a synthetic site of N routes
and publishes through `createPageSiteRelease`. A pass-through proxy reads the
PostgreSQL wire protocol, so statement counts, per-stage times and advisory-lock
waits are measured on the wire, not in the code under test, and `--rtt-ms`
simulates a network round trip (a parameter, not a measurement of any provider).
It never reads production data, credentials, storage or a real publication.

```bash
RAVI_PAGES_BENCH_PG_BIN=/opt/homebrew/opt/postgresql@17/bin \
  bun scripts/pages-publish-scale-bench.ts --label after --routes 1500,10 --rtt-ms 0,11 --out /tmp/after.json
bun scripts/pages-publish-scale-bench.ts --report /tmp/before.json /tmp/after.json
```

To compare against another commit, copy **both** `scripts/pages-publish-scale-bench.ts`
and `src/server/console/pages/publish-scale.test-helpers.ts` (the script imports
it) into a clean checkout of that commit, at the same relative paths, and run the
script there for `before`; the results record the sha256 of both files, and the
report refuses to compare runs whose files differ. The equivalence table compares
the normalized manifest, the release rows and the route order of both runs. The
manifest PUT to object storage is not part of it (the metadata storage driver is
used).
