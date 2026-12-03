# Ravi SDK — Runbook

## A pull request conflicts on a generated file

- If the conflict is on `info.version`, `REGISTRY_HASH`, `GIT_SHA` or a single
  line listing every command or type, a generator regressed: the committed
  value must be fixed or one item per line. Run
  `bun test src/sdk/client-codegen/committed-artifacts-merge.test.ts`.
- Otherwise the two pull requests changed the same command, or added commands
  next to each other in the sorted order. Merge `dev`, regenerate
  (`ravi sdk client|swift|dart generate`, `ravi sdk openapi emit --out
  docs/openapi.json` and `--out openapi.json`) and commit the output.

## Building a package

- `ravi sdk client|swift|dart generate --stamp` writes the real registry hash
  and git SHA. Run it after any commit step and never commit the result; the
  drift check reports a stamped file. The npm release does this for
  `@ravi-os/sdk` in `.github/workflows/sdk-release.yml`.

## Regenerating outside the gateway

With `RAVI_CONTEXT_KEY` in the environment the CLI runs through the daemon's
gateway and writes into the installed package. Regenerate with
`env -u RAVI_CONTEXT_KEY RAVI_STATE_DIR=$(mktemp -d)` and an absolute `--out`.
