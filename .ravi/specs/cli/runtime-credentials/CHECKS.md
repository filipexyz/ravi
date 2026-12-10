# Runtime credentials agent-first CLI contract / CHECKS

## Checks

- `runtime credentials status <unknown-id> --json` MUST exit 1 with the
  `CREDENTIAL_NOT_FOUND` envelope and up to three `suggestions` built from
  real credential ids and labels.
- `runtime credentials enable|disable|rename|reset-health <unknown-id> --json` MUST
  exit 1 with `CREDENTIAL_NOT_FOUND` even though the store raises a plain
  `Error` for that case.
- `runtime credentials refresh <unknown-id> --json` MUST exit 1 with
  `CREDENTIAL_NOT_FOUND` on the async path too.
- Every error envelope and suggestion list in this domain MUST carry only
  credential ids and labels — secret env var names, secret values and
  unredacted auth-profile paths MUST NOT appear.
- `runtime credentials list --fields a,b,c --json` MUST return credential
  items containing only the requested fields.
- `runtime credentials rename <id> <label>` MUST write nothing without `--execute`; with it, only `label` and `updatedAt` change (id, fingerprint, `sessionCompatibilityKey`, status, health and pool selection stay identical), a label already used in the same runtime provider or an invalid one (empty, over 80 characters, control or bidi characters) MUST fail without writing, and no secret value may appear in the result. A clash exits 1 with `CREDENTIAL_LABEL_CONFLICT`, an invalid label exits 2 with `USAGE_ERROR`, a label that spells the not-found phrase is never reported as `CREDENTIAL_NOT_FOUND`, and renaming a `claude`, `codex` or `grok` credential MUST return a `notices` entry about passing `--label` on the next provider reconfigure.
- The declared unbraked mutations (`add`, `import`, `enable`, `disable`,
  `reset-health`, `refresh`) MUST keep immediate-write behavior; any future
  `remove` op MUST ship with the `--execute` write brake from its first
  release.
- The test suite `bun test src/cli/commands/runtime-credentials.test.ts`
  SHOULD pass after any change to this contract surface.

## Status response variants

- `bun test src/cli/commands/runtime-credentials.test.ts` validates empty/nonempty status listings and a selected credential with health; incomplete objects MUST fail.
- Generated TypeScript, Dart and Swift status responses MUST expose credential/health and listing fields as named properties, never degrade the whole result to an untyped JSON alias. `sdk client check`, `sdk dart check`, `sdk swift check` MUST show no drift.
