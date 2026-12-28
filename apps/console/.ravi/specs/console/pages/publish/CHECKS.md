---
id: console/pages/publish
mode: checks
---

# Publish Checks

- `ravi pages create/update` is documented as site metadata only; content upload
  is documented as `ravi pages publish`.
- Publish never mutates an existing artifact version.
- Publish finalization validates staged objects before creating an active site
  release.
- Active publish fails with `publish_unread_comments` before artifact
  version/publish/release creation when the target route has open comments newer
  than the actor's read receipt.
- A dedicated Page comments read action can advance the actor's route read
  receipt; plain Pages listing does not silently acknowledge comments.
- Comments authored by the publishing actor do not count as unread for that
  actor.
- Existing release activation applies the same unread comment gate.
- CLI route-visibility updates (`cli_visibility_update`) and the operator
  overlay visibility toggle (`operator_visibility_update`) bypass the unread
  comment gate because they reuse existing content.
- Direct object-storage upload credentials are scoped and short-lived.
- Idempotency keys prevent duplicate versions and releases.
- Publishing to `/pitch` does not break assets through root-relative paths.
- `/_ravi/*` cannot be published as a user route.
- Package manifesto `uses` (when present) is a catalog action-id
  allowlist only; publish snapshots revisions per
  `console/pages/connectors` and never stores tokens or scopes there.
- Finalize `publish.uses` is stored exactly like manifesto `uses`; finalize
  with both forms naming different ids fails `publish_validation_failed`, and
  an unknown id in `publish.uses` fails before any publish row exists.
- Failed publish does not change `page_sites.active_release_id`.
- Audit events exist for upload session, artifact version, publish, release, and
  activation events.
- Error responses do not expose reserved slug/path or storage internals.
- Finalize `publish.presentation` is stored at
  `artifact_versions.metadata_json.presentation` and not in the package
  manifest; an unknown key, a wrong shape or more than 16 KiB fails
  `publish_validation_failed` before any publish row exists.
- The page kit refuses callers without `console.projects.link`,
  `artifacts.publish`, a publishing role and project write
  (`PUBLISH_NOT_ALLOWED` / `PROJECT_ACCESS_DENIED`), and a host of another
  project (`404 NOT_FOUND`, never a bare 404).
- A page file with no tags and no theme comes back `changed: false` without
  `html`; shipping a page the kit already rewrote gives the same bytes.
- A request above 4 MiB is refused with `413 PAYLOAD_INVALID`; rewritten files
  past 4,000,000 bytes answer `422 KIT_INVALID` with `KIT_TOO_LARGE`.
- A live file without tags gets the theme-live script, not the runtime.
- Kit blocks go right after `<meta charset>`, else `<head>`, else a new
  `<head>`; `<html lang>` is added only when missing; each tag gets
  `data-ravi-id="r<n>"`, an existing one replaced.
- The kit JSON never contains `<`, U+2028 or U+2029.
- A required widget field with no matching column, an unknown widget or theme,
  an unclosed or nested tag, and invalid `data` answer `422 KIT_INVALID` with
  diagnostics carrying the page path, line and column.
- `uses` holds full catalog ids, deduplicated and sorted, and never
  `ravi.pages.theme.get`; the page's `kit.uses` holds it only for a private
  route following the theme pointer.
- `pages/outdated` lists a route after a newer published version of a widget
  it shipped or a new version of the effective theme, and lists nothing for
  routes published without a presentation.
- A route shipped following the pointer while no theme applied is listed
  (`pinned: null`) once a theme is set; one shipped with an explicit ref is
  listed only for a newer version of that item; one shipped with `none` never
  for its theme.
- The release phase of a publication sends at most
  `F + 3k + ceil(R/B_r) + (1 + g) * ceil(V/B_v)` statements (`F <= 40`, `g` = 1
  with isolated origins, else 0): copying the active routes is one multi-row
  insert per batch and the edge manifest and the origin grants read the versions
  in batches, never one statement per route. The upload phase (one asset insert
  per file of the package) is outside it (`publish-scale.db.test.ts` computes
  the ceiling from the constants, with and without isolated origins;
  `publish.test.ts` checks the repository calls at 10 and 1,500 routes).
- The batched copy writes the same release as the loop it replaced: the same
  rows, in the same order, the same `manifestHash`, the same edge manifest
  (routes, one artifact entry per version in order of first use, files ordered
  by path), under the same site lock, and a failure after the first batch leaves
  no release row and no release route behind.
- Concurrent publications on one site are serialized by the site lock: none is
  lost, release numbers are consecutive and each release holds the previous
  routes plus its own.
- A publication on one site or organization writes nothing of another, and a
  version of another organization or project is refused before any release row
  exists.
- Upload session, finalize and create release log one `Ravi Pages publish timings`
  line and finalize and create release return `timingsMs`, with the stages of the
  publish spec ("Stage Timings"): names and milliseconds only, concurrent
  publications keep separate clocks, and a failure is logged as `failed` and
  rethrown unchanged (`publish.test.ts`, "stage clock"). Free text sent as the request id never appears in the line (`requestRef` is the id only when it has the shape of a UUID, else a digest; a UUID-shaped value from the caller is kept, see the spec), and a reused upload session reports `upload_policy`. The error logs and the Sentry event of a failed publication carry `requestRef` too, never the raw id, and the `x-request-id` header is removed from the Sentry event after the SDK integrations (`src/lib/sentry-scrub.test.ts`; `publish.test.ts`, "no error log and no Sentry event" and "secondary publish failures"). Before any effect, the release service checks that the body is an object, that the route list is a NON-EMPTY list of objects, and that an upload session id is a UUID; an absent or non-object body, a missing, empty or non-list route list, or an item that is not an object is a 400 `publish_validation_failed` with no storage write, no edge state update and no audit row (`publish.test.ts`, "an empty route list is refused before any storage write"), while the normalization of each route stays inside the transaction. These apply to the creation in the service (a finalize with a null body is a 404; the CLI route only selects finalize for a textual id); an upload session id that is not a UUID is a 404 `publish_upload_missing` in the service and the Console route, and a 400 `PAYLOAD_INVALID` through the CLI route (which translates the service error and only selects finalize for a textual id); none of these is an unexpected failure. Every `Sentry.init` of the Console server wires `beforeSend` and `beforeSendTransaction` to the scrub (proved by reading the four files, `src/lib/sentry-scrub.test.ts`, not by loading the modules). Unexpected Console failures are sanitized before the SDK captures them (`src/server/console/capture-exception.ts`), proved through the real POST handler to the serialized envelope, errors and sampled transactions (`src/app/api/console/[[...segments]]/route.sentry.proof.ts`, run by explicit path in its own CI step; module mocks last for the whole process, so it has no `.test.` in its name). The converter used by the tests is the one resolved from `@sentry/nextjs` (nested `@sentry/core` 10.52.0), not the root `@sentry/core` 10.55.0; both normalize dashes to underscores, the tests set the attributes by hand and the SDK writing them on the root span is established by reading its source, not by running it. The request id header is removed from the event under both spellings, `x-request-id` and the span attribute `http.request.header.x_request_id` (`src/lib/sentry-scrub.test.ts`).
