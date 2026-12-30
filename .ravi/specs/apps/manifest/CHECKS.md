# Ravi App Manifest / CHECKS

## Checks

- `ravi specs get apps/manifest --mode rules --json`
  - Confirms the manifest contract is indexed and retrievable.

- Manifest parse check
  - Parse every discovered `ravi.app.json` as JSON.
  - Fail if `schema` is missing or not `ravi.app/v1`.
  - Fail if required fields are missing.

- App id check
  - Fail if `id` does not match
    `^[a-z][a-z0-9-]*(/[a-z][a-z0-9-]*)*$`.
  - Fail on duplicate ids and report both paths.

- Interface check
  - Fail if `interfaces.cli` is missing.
  - Fail if `interfaces.cli.command` is missing or resolves through the
    dynamic `ravi <app-id>` route.
  - Accept `ravi <app-id>` only when `<app-id>` is a registered static command
    and static resolution cannot re-enter the App Router.
  - Warn if a CLI interface is machine consumed but does not declare JSON
    support.
  - Warn when new manifests declare SDK/tool/stream compatibility metadata
    without a migration reason.
  - Fail if `interfaces.ui` has malformed routes, views, queries, actions, or
    forbidden raw UI code/style keys.
  - Fail if UI routes omit design-system icons.
  - Confirm UI-backed manifests satisfy `apps/ui`.

- Operation check
  - Fail if `operations` exists and is not an object.
  - Fail if operation ids are not fully qualified dot ids.
  - Fail if operation `interface` is not `builtin`, `cli` or `script`.
  - Fail if builtin operations omit an allowlisted `handler`.
  - Fail if CLI operations omit `command` or target a different undeclared CLI.
  - Fail if a CLI operation resolves back through its own dynamic app alias.
    Accept identical text only when it resolves to a registered static command.
  - Fail if a command contains shell operators, substitutions, redirection, or
    otherwise requires shell evaluation.
  - Fail if `{args}` is repeated or embedded inside another token.
  - Confirm shell-like user input is passed as literal argv with `shell: false`.
  - Fail if UI query/action operation references are undeclared.
  - Warn if operations omit `mutating`.
  - Fail if mutating, sensitive, or identity-dependent operations omit
    `permission` or `permissions`.

- Permission check
  - Fail if `required`, `optional`, or `mutating` is missing or is not an array.
  - Fail if an operation-level permission is absent from the appropriate
    manifest permission array.
  - Fail if any permission declaration appears to contain a token, key, or raw
    credential.
  - Confirm manifest permissions are treated as requirements, not grants.

- Child-context check
  - Warn and default to an empty capability set when an installed v1 manifest
    omits `context`; fail if `context.allow` is present but not an array.
  - Require new and regenerated manifests to declare `context.allow`.
  - Fail if an entry is not an explicit
    `permission:objectType:objectId` capability.
  - Fail if context metadata requests implicit inheritance.
  - Fail if context metadata contains a raw key, token, credential, or secret.
  - Confirm `context.allow` is treated as a requested ceiling, not a grant.

- Storage check
  - Fail if `storage` exists and is not an object.
  - Fail if `storage.sqlite` or `storage.files` exists and is not an array.
  - Fail if SQLite entries have invalid `id`, `kind`, `path`, `tables`,
    `migrations`, or `retention` shapes.
  - Fail if file storage entries have invalid `path`, `kind`, or `retention`
    shapes.
  - Fail if storage paths use parent directory segments or operator-specific
    absolute paths instead of relative paths or approved tokens such as
    `$RAVI_STATE_DIR`.

- Versioning check
  - Warn if `versioning` exists and is not an object; do not fail.
  - Confirm no command reads `versioning.compatibility` or runs entries of
    `versioning.migrations`; migrations stay app-owned.

- Event check
  - Fail if `events` exists and is not an object.
  - Fail if `events.emits` or `events.consumes` exists and is not an array.
  - Fail if event topics are not dot-separated topics such as
    `ravi.apps.checked`.
  - Fail if event durability is not `ephemeral`, `logged`, or `replayable`.
  - Fail if consume replay flags are not booleans.
  - Warn when event entries omit `schema`/`schemaRef`, emit `when`, or consume
    handler/interface metadata.

- Discovery safety check
  - Confirm manifest indexing does not spawn binaries, import app code, run
    health checks, or mutate storage.

- Health check
  - Warn if the app has no health check.
  - For CLI-backed health checks, prefer commands ending in `--json`.

- App/CLI consistency check
  - Every manifest should satisfy `apps/cli`.
  - UI, SDK, tool, and automation adapters should resolve the same App Router
    operation.
  - Running with and without `--json` should use the same authorization and
    child-context path.

- Composition check (`provides`, `requires`)
  - Fail if `provides` is not an object, or a key is not `<app-id>/<service>`
    starting with the app's own id.
  - Fail if an offered `version` is not an exact `x.y.z` (a range, a
    prerelease, a leading zero, or `latest` all fail).
  - Fail if `operations` is empty, repeats an operation, names an operation the
    manifest does not declare, or names the permission provider operation.
  - Fail if `requires` is not an object, a key is not `<app-id>/<service>`, a
    range cannot be read (`latest`, `*`, `1.x`, a prerelease, empty, a fourth
    comparator), or the app requires its own service.
  - Pass ranges such as `^1`, `~1.2`, `1.4.0`, `>=1.2.0 <2`.
  - Fail every app on a cycle of `requires` with `requires cycle: a -> b -> a.`;
    an app that only leads into the cycle passes, with a warning.
  - Pass, with a warning that names the requirement and the reason
    (`no app with that id is installed`, `the provider's manifest is invalid or
    ambiguous`, `the provider does not offer that service`, `the provider
    offers <version>`), an app whose requirement nothing satisfies; the warning
    clears when the provider appears.
  - Confirm discovery resolves requirements from the manifests it already read,
    without starting, installing or querying any app.
  - Confirm a source filter does not change what is satisfied: a state app that
    requires a repo or plugin app has no warning in the `--source state` view, and a
    cycle across two sources is an error in every view.
  - Warn, naming the missing entries, when a required provider's `context.allow`
    asks for something the requiring app's own `context.allow` does not cover
    (the same entry covers it, nothing else does); no warning once it does.
  - Warn `the provider's manifest is invalid or ambiguous` (not `no app with that id
    is installed`) when the required app's manifest does not parse.
  - Confirm an app with neither field is validated and reported exactly as
    before.

- Credential check (`credentials`)
  - Fail if `credentials` is not an object, or a provider key does not match
    the broker's identifier rule `^[a-z0-9][a-z0-9._-]*$` (a space or an
    uppercase letter fails; `google_ads` and `my.provider` pass).
  - Fail if an entry is not an object or has a key other than `connection`,
    `health` and `actions`.
  - Fail if `connection` is not an object with only `flag` and `default`, if
    `flag` is not a long flag such as `--connection`, or if `default` is not a
    connection id such as `default`.
  - Fail if `health` names an undeclared or mutating operation.
  - Fail if `actions` is not an object, a key names an undeclared operation, or
    a list is empty or holds anything but action names.
  - Warn when a provider declares no actions.
  - Confirm `ravi apps check` passes a valid block without running the health
    operation (`bun test src/apps/service.test.ts`).
  - Confirm `ravi apps show <id> --json` returns the block unchanged and the text
    output prints one `credentials:` line per provider
    (`bun test src/cli/commands/apps.test.ts`).
  - Confirm the YouTube manifest declares, per operation, exactly the actions its
    client passes to the broker, reads only for read operations and at least
    one write for a mutating one (`bun test src/apps/youtube/credential-authority.test.ts`).
  - Confirm the block grants nothing: the broker still checks
    `use:credential:<provider>:<connection>`, `execute:<provider>:<action>` and
    its approval policy.

- Engines check (`engines`)
  - Fail if `engines` is not an object, or `engines.ravi` is not a version range
    (`latest`, `*` and free text fail; `>=3.261` and `^3.261.0` pass).
  - Confirm an install from a folder refuses a Ravi outside the range with
    `APP_ENGINE_MISMATCH` (`bun test src/apps/store/store.test.ts`).

- `bun test src/apps/restricted-turn.test.ts`: operator-only trust, exact manifest hash/path, syntax negatives, app grant, invalid declarations, revocation and shared Bash-hook behavior.
