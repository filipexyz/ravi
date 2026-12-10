# Ravi Apps Store / RUNBOOK

## Operator flow

```bash
ravi apps search
ravi apps install blog              # plan, exit 3
ravi apps install blog --execute
ravi apps allow blog --agent main --execute
ravi apps verify
```

## Maintainer flow (index repository)

```bash
ravi apps index build
ravi apps index sign index.json --key ~/.ravi-keys/publish.key
ravi apps index verify
```

Rotate publication or block keys: `ravi apps index keys --publish <k> --block <k>`,
then sign `keys.json` with the offline root key. Withdraw a version:
`ravi apps index block --id <id> --version <v> --reason "..."`, sign
`blocklist.json` with the block key. Renew the block list before it expires by
running `ravi apps index block` without `--id`.

## Triage

- `APP_STORE_SOURCE_UNCONFIGURED`: this build has no root key compiled in.
- `APP_STORE_ROLLBACK`: a served file is older than one already accepted;
  suspect a stale mirror or a replay, never delete `state.json` to pass it.
- `APP_TREE_CHANGED`: files under `$RAVI_STATE_DIR/apps/<id>` changed after
  install; reinstall or roll back.
- An app that "disappeared" for an agent: check `ravi apps verify` for
  `visible to` and quarantine.
- `APP_ENGINE_MISMATCH`: the app's `engines.ravi` does not include the running
  Ravi; update Ravi or install a version whose range includes it.
- `APP_GRANTS_MISMATCH` whose `connections.added` names providers: the index
  entry was built before providers were derived from `credentials` and lists
  `connections: []`. Rebuilding and signing the index again does not fix it,
  because a rebuild keeps a published version's entry as it is; bump the app's
  version and publish the new one, whose entry carries the providers.
- An update cleared exposure with no new command: check the plan's
  `credentials:` line (or `grants.connections` in `--json`); a provider the
  app starts or stops declaring is a change of grants.
