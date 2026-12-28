---
id: console/pages/publish
mode: why
---

# Why Publish Is Its Own Spec

Publishing is where storage, artifacts, site routing, auth, quotas, and audit
meet. Keeping it separate from the general Pages spec makes it easier to
parallelize implementation without blurring the boundary between artifact
identity and web serving.

## Why Support Three Modes

The root-site mode is the fastest path for users.

The route mode lets a project compose a site from multiple independent
artifacts.

The site manifest mode lets agents update a whole site atomically, which avoids
half-updated route maps and gives users a clean release activation model.

## Why Direct-To-Storage Staging

Artifacts may become too large for the app server request bodies and execution
timeouts.

Staging directly into private object storage keeps the Console in control of
authorization and finalization while avoiding expensive or fragile server-side
file proxying.

## Why Immutable Versions

Immutable artifact versions make release activation, audit, cache control, and
provenance straightforward. A publish can change what a site serves, but it must
not rewrite what an old artifact version meant.

## Why The Page Kit Splices Instead Of Serializing

Agents and people write the page HTML; the kit only adds what the tags need.
Splicing at parser positions keeps every other byte as written, so a page with
no tags ships exactly as authored, a diff between releases shows only real
changes, and shipping a downloaded page again is idempotent.

## Why Presentation Lives On The Artifact Version

The theme, widget and runtime versions a page inlined are facts about that
immutable version, like its connector allowlist. Keeping them out of the
package manifest leaves the upload-session hash check untouched, and
`pages/outdated` can compare them with what the Library holds now without
reading the files.
