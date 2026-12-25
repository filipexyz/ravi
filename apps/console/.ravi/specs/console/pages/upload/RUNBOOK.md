---
id: console/pages/upload
mode: runbook
---

# Upload Runbook

## Agent-Facing Publish Flow

Agents MUST treat Ravi Pages content as artifacts.

`ravi pages` inspects or updates the project Pages host: visibility defaults,
custom hostnames, and related settings. `ravi pages create` is
compatibility/repair only. It does not upload HTML, assets, or release content.

Use this flow for a local HTML directory:

```bash
ravi pages publish <project-ref> ./site --route / --visibility public --entrypoint index.html
```

Use this flow when the output is already a local Ravi artifact:

```bash
ravi pages publish <project-ref> <artifact-id> --route / --visibility public
```

`ravi pages publish` builds or reads the local artifact package, creates the
Console upload session, uploads files to the signed staging policy, finalizes the
artifact version, and activates the Pages release.

The command uses the artifact upload/publish pipeline under the hood, but Pages
operators and agents should use the Pages command surface.

## Smoke Test

1. Create a small directory with `index.html`.
2. Run `ravi pages publish <project> ./site --route / --visibility public`.
3. Confirm upload session status is finalized.
4. Confirm artifact version metadata has final object keys.
5. Confirm site has an active release.
6. Open the returned project Pages URL, for example
   `https://<organization>-<project>.ravi.page/`.

## Debug Upload Failures

1. Inspect the upload session actor, project, site, status, expiry, and staging
   prefix.
2. Confirm every upload policy file has a matching CLI upload attempt.
3. Confirm required signed headers were sent.
4. Check staged object metadata for the expected hash and path.
5. Check Console audit for storage signing or provider errors.

## Debug Finalize Failures

1. Verify the upload session did not expire.
2. Compare submitted manifest file count with staged objects.
3. Compare submitted sizes and hashes with staged object headers/metadata.
4. Confirm final keys were not partially promoted after failure.
5. Confirm no new active release was set.

## Recovery

Expired or failed staging prefixes MAY be garbage-collected asynchronously.

If promotion succeeds but release activation fails, keep the artifact version
and mark the publish failed with an activation error. The user can activate or
publish again.
