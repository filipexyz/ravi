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
- A command template naming an absolute path, a `~` path, a `..` path, an absolute `--flag=value` or a non-`ravi` absolute executable MUST be reported; `bun ./cli.ts`, `bun cli.ts`, `bun src/cli.ts`, `./bin/run.sh` (passes the check; starting it needs an exec bit the package does not keep), a URL flag, `{args}` and `ravi` (bare or by path) MUST NOT (`src/apps/store/command-paths.test.ts`, "appCommandEscapes").
- A local install of a package whose command names a file outside it MUST fail with `APP_COMMAND_OUTSIDE_PACKAGE`, exit 1; the same package with `bun ./cli.ts` MUST install, pass the run guard, verify and check clean ("refuses to install a package…", "installs and runs the same package…" in `command-paths.test.ts`; the guard is called, the CLI is not spawned there).
- Through the router, a store app whose relative CLI (`bun ./cli.ts {args}`) is inside its copy MUST run and return its JSON, and the same install with `bun` from PATH and an absolute script argument MUST be refused with `APP_COMMAND_OUTSIDE_PACKAGE` without running the outside script (`src/apps/router.test.ts`, "runs a store app's relative CLI from its copy, and refuses `bun` on PATH with an outside script").
- A rollback to a kept version whose command names a file outside it MUST fail with `APP_COMMAND_OUTSIDE_PACKAGE` ("refuses a rollback to a kept version…"); `apps verify` MUST list one problem per flagged token, each naming its site, so two tokens in one command give two problems for the same site ("reports every site…", "reports each flagged token of one command…").
- A store app installed before the check, whose receipt matches its tree but whose command names a file outside the copy, MUST stay listed as valid, MUST be refused at run with `APP_COMMAND_OUTSIDE_PACKAGE` exit 3 and a message naming `bun ./cli.ts`, and MUST be reported by `apps verify` and as an error by `apps check` ("refuses to run, and reports, an install written before this check existed").
- Through the router, such an existing install MUST answer `APP_COMMAND_OUTSIDE_PACKAGE` and run nothing: the outside script's marker file stays absent (`src/apps/router.test.ts`, "refuses a store app whose command runs a file outside its approved copy, and runs nothing").
- The public `apps run` contract for that refusal MUST keep code `APP_COMMAND_OUTSIDE_PACKAGE`, exit 3, the headline "Ravi app runs a file outside its approved copy.", a next step naming `bun ./cli.ts` and `--allow-code`, and no host path, in JSON and text (same router test).
- `apps verify <id>` MUST report an intact app as ok while another app root cannot be read ("verifies one app from its own copy even when another app root cannot be read").
- An edited installed copy MUST be refused as `APP_TREE_CHANGED` before the command-path check runs ("checks the tree hash before the command paths…").
- `apps check` MUST judge a repository app by its own origin (warning) even when a store install shares its id ("judges a repository app by its own origin…").
- `apps check` MUST only warn for a sideloaded app whose command names a file outside its folder ("only warns in apps check…").
- The forms the SPEC lists as not seen (glued short flag, `file:` URL, `env VAR=/abs`, compound value) MUST stay unreported, so a change of coverage changes the SPEC too ("documents the forms the static check does not see").
- A folder added to the state apps directory after the store started MUST be invalid; one present before MUST stay valid.
- A blocked version MUST be quarantined and hidden after a refresh.
- An update MUST fail with `APP_UPDATE_COOLDOWN` inside 24 hours; rollback MUST return the previous version.
- `apps index build` MUST fail when a published version is rebuilt with other files.
- A local `code` app MUST fail without `--allow-code`; an id another source declares MUST fail with `APP_ID_CONFLICT`.
- A manifest's `credentials` providers MUST appear, sorted, in `grants.connections` of its classification and index entry, and the class MUST stay `compose`; a manifest without the block MUST yield `[]` (`src/apps/store/store.test.ts`).
- An update whose only change is a provider added to `grants.connections` MUST clear exposure (`src/apps/store/store.test.ts`).
- The owner's install card MUST name every `credential provider <id>` before operations, in Portuguese and English, with thirteen providers and fourteen operations, capping only the operations, and an update that drops the providers MUST name each under what the app loses (`src/permissions/grant-requests/app-requests.test.ts`).
- The owner's card MUST show each provider id whole in Portuguese and English: `google_ads` with its underscore, a 70-character id uncut, and `legacy_` as inline code (`src/permissions/grant-requests/app-requests.test.ts`).
- The card of an app that gains 150 providers MUST reach the owner naming every one, in order: on Slack in sections of at most 3,000 characters (`src/approval/slack-blocks.test.ts`, `src/channels/slack/grant-request-adapter.test.ts`), on WhatsApp as one message (`src/channels/whatsapp/grant-request-adapter.test.ts`).
- An install from a folder MUST fail with `APP_ENGINE_MISMATCH` when the running Ravi is outside `engines.ravi`, and pass when it is inside (`src/apps/store/store.test.ts`).
- Agent file writes under `apps/` and `app-store/` of the state directory MUST be refused.

## Manual Checks

```bash
RAVI_STATE_DIR="$(mktemp -d)" ravi apps install --from <app-dir>            # exit 3, plan
RAVI_STATE_DIR="$(mktemp -d)" ravi apps index build <repo> --check
ravi apps index verify <repo> --root <root-pubkey>
```
