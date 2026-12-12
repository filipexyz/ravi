---
id: apps/store/checks
title: "Ravi Apps Store Checks"
kind: checks
domain: apps
capability: store
---

# Ravi Apps Store Checks

## Regression Tests

- An app whose commands are all exposed `ravi` commands MUST classify as `compose`; a shell, an admin group, an unmarked write or the Omie builtin MUST classify as `code` (`src/apps/store/store.test.ts`).
- A refresh MUST fail with `APP_STORE_SIGNATURE_INVALID` when `index.json` or `keys.json` is signed by the wrong key.
- A refresh MUST fail with `APP_STORE_ROLLBACK` for an older serial, and with `APP_STORE_SOURCE_EXPIRED` for an expired file.
- An install MUST leave the app hidden from every agent until `allow`; the agent run fails with `not_found` before and passes after (`src/apps/router.test.ts`).
- A run MUST fail with `APP_TREE_CHANGED` after a file under the installed app changes.
- A command template naming an absolute path, a `~` path, a `..` path, an absolute `--flag=value` or a non-`ravi` absolute executable MUST be reported; `bun ./cli.ts`, `bun cli.ts`, `bun src/cli.ts`, `./bin/run.sh`, a URL flag, `{args}` and `ravi` (bare or by path) MUST NOT (`src/apps/store/command-paths.test.ts`, "appCommandEscapes").
- A local install of a package whose command names a file outside it MUST fail with `APP_COMMAND_OUTSIDE_PACKAGE`, exit 1; the same package with `bun ./cli.ts` MUST install, run, verify and check clean ("refuses to install a package…", "installs and runs the same package…").
- A store app installed before the check, whose receipt matches its tree but whose command names a file outside the copy, MUST stay listed as valid, MUST be refused at run with `APP_COMMAND_OUTSIDE_PACKAGE` exit 3 and a message naming `bun ./cli.ts`, and MUST be reported by `apps verify` and as an error by `apps check` ("refuses to run, and reports, an install written before this check existed").
- Through the router, such an existing install MUST answer `APP_COMMAND_OUTSIDE_PACKAGE` and run nothing: the outside script's marker file stays absent (`src/apps/router.test.ts`, "refuses a store app whose command runs a file outside its approved copy, and runs nothing").
- An edited installed copy MUST be refused as `APP_TREE_CHANGED` before the command-path check runs ("checks the tree hash before the command paths…").
- `apps check` MUST only warn for a sideloaded app whose command names a file outside its folder ("only warns in apps check…").
- The forms the SPEC lists as not seen (glued short flag, `file:` URL, `env VAR=/abs`, compound value) MUST stay unreported, so a change of coverage changes the SPEC too ("documents the forms the static check does not see").
- A folder added to the state apps directory after the store started MUST be invalid; one present before MUST stay valid.
- A blocked version MUST be quarantined and hidden after a refresh.
- An update MUST fail with `APP_UPDATE_COOLDOWN` inside 24 hours; rollback MUST return the previous version.
- `apps index build` MUST fail when a published version is rebuilt with other files.
- A local `code` app MUST fail without `--allow-code`; an id another source declares MUST fail with `APP_ID_CONFLICT`.
- Agent file writes under `apps/` and `app-store/` of the state directory MUST be refused.

## Manual Checks

```bash
RAVI_STATE_DIR="$(mktemp -d)" ravi apps install --from <app-dir>            # exit 3, plan
RAVI_STATE_DIR="$(mktemp -d)" ravi apps index build <repo> --check
ravi apps index verify <repo> --root <root-pubkey>
```
