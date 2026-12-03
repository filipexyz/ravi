# Ravi SDK — Checks

- `bun test src/sdk/client-codegen/committed-artifacts-merge.test.ts`: two pull
  requests adding commands that are not neighbours in the sorted order merge
  without conflict in every committed generated file and the merge equals the
  file generated with both commands (synthetic registries and the real one); a
  branch that did not regenerate is still caught by the drift comparison; a
  stamped version file is reported as drift; only `--stamp` writes the real hash.
- `ravi sdk openapi check --against docs/openapi.json` and `--against
  openapi.json`, `ravi sdk client check`, `ravi sdk swift check` and
  `ravi sdk dart check` pass on the committed tree (CI shard 4).
- Mutants that must fail the merge test: the real registry hash or git SHA in a
  committed version file, the spec hash in the OpenAPI snapshot, the client's
  return types imported on one line, a drift comparison that accepts anything.
