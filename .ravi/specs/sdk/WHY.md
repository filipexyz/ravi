# Ravi SDK — Decisions

## Committed generated files carry no registry-wide value

Until 03/12/2026 the committed OpenAPI snapshots and SDK version files carried
the hash of the spec (`info.version`), the registry hash (`REGISTRY_HASH`) and
the git SHA of the generating commit (`GIT_SHA`), and the TypeScript client
imported every return type on one line. Each of those is one line that every
pull request adding a command rewrites (and, for `GIT_SHA`, every pull request
that regenerates at all). Two open pull requests therefore always conflicted
after each merge into `dev`, even when they added unrelated commands, and had to
be republished, which reopened the CI queue for all of them. On 03/12 three
pull requests of the app hook were republished three times each for this alone.

The fix keeps the files in the repository and keeps the drift checks
byte-for-byte: the committed files carry fixed values on those lines, the
client imports one name per line, and a package build stamps the real hash and
SHA into what it ships. Not versioning the generated files at all was the other
option; it changes what the drift check compares and was left to the
maintainer.

The registry hash header (`x-ravi-registry-hash`) is informational: the gateway
does not read it. A client built from the committed sources sends
`unstamped`; the published `@ravi-os/sdk` sends the real hash.
