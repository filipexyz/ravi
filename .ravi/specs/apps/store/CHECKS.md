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
