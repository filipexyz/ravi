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
- `APP_COMMAND_OUTSIDE_PACKAGE`: a command of the app names a file outside its
  folder (typically `bun /path/to/checkout/cli.ts`), so the approved copy is
  not what would run. Change every command to a path relative to the app
  folder (`bun ./cli.ts {args}`), then install the folder again
  (`ravi apps install --from <folder> --allow-code --execute`, since an app
  that runs anything but `ravi` is a `code` app): the owner approves the new
  tree hash. Exposure is kept only when grants and class are unchanged (for
  example, only `interfaces.cli.health` moved); the install plan says which,
  and step 3 of the upgrade path below covers re-allowing.

## Upgrading to a Ravi that checks command paths

The check refuses to run store apps whose commands still name a checkout, so
fix them before installing the Ravi that carries it, not after:

1. `ravi apps check --json` and `ravi apps verify --json` on the current
   release list nothing new yet. List every installed manifest, nested app
   ids included, with the default state directory when `RAVI_STATE_DIR` is
   unset, and read each command by hand:
   `find "${RAVI_STATE_DIR:-$HOME/.ravi}/apps" -name ravi.app.json`.
   To sort them, this grep finds the unquoted forms (an absolute, `~` or `..`
   path, also after `=`); it does not see a path inside quotes
   (`"bun \"../x/cli.ts\""`), so it is a hint, not the inventory:
   `grep -rlE '"(command|health)": *"([^"]*[ =])?(/|~|([^" ]*/)?\.\.(/|"| ))' "${RAVI_STATE_DIR:-$HOME/.ravi}/apps" --include=ravi.app.json`.
   After the upgrade, `ravi apps verify` is the authority.
2. For each store app found, make every command in its source folder relative
   (`bun ./cli.ts {args}`; an absolute system executable such as
   `/usr/bin/python3` becomes its bare name, `python3`; a `--flag=~/x` value
   or a URL with `..` is also refused, so move it out of the static template), confirm the folder reads as a package (no dot
   files, symlinks or binary files, at most 100 files and 1 MiB) and that the
   app does not import files outside it or packages it does not ship.
3. Reinstall each corrected folder. Read the install plan: when it says the
   grants changed, exposure is cleared and the app must be allowed again for
   each agent (`ravi apps allow <id> --agent <agent> --execute`); when grants
   are unchanged (for example, only `interfaces.cli.health` moved), exposure
   is kept. Confirm the agents with `ravi apps verify <id>`. Until it is
   reinstalled, the old copy keeps running on the old release.
4. Install the new Ravi, then run `ravi apps verify`: no store app should show
   "outside the app folder".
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
