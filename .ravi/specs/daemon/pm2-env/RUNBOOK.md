# Daemon PM2 Environment / RUNBOOK

Run from the operator's terminal, with the installed CLI, in the shell that normally restarts Ravi. The commands below
print the names a registration or a dump file holds, never their values; none reads `.env`. The comparison is manual and
informative: no command here gives a verdict.

## Read the names

Names the two service registrations hold now (the `env` of each, from `pm2 jlist`):

```sh
pm2 jlist | python3 -I -c 'import json,sys; ls=[l for l in sys.stdin.read().splitlines() if l.startswith("[") and not l.startswith("[PM2")]; [print(p["name"], "pm_id", p["pm_id"], p["pm2_env"].get("status"), sorted(p["pm2_env"].get("env") or {})) for p in (json.loads(ls[-1]) if ls else []) if p.get("name") in ("ravi", "ravi-channels")]'
```

Names the saved process list holds (`dump.pm2`; run it again with `dump.pm2.bak`):

```sh
python3 -I -c 'import json,os,sys; p=sys.argv[1]; [print(a.get("name"), sorted(a.get("env") or {})) for a in (json.load(open(p)) if os.path.exists(p) else []) if a.get("name") in ("ravi", "ravi-channels")]; os.path.exists(p) or print("(no " + os.path.basename(p) + ")")' "${PM2_HOME:-$HOME/.pm2}/dump.pm2"
```

Names in the state-directory `.env`: open the file in your local editor and read the names its assignments define. No
command here reads that file, so no tool prints its contents.

Compare by eye. A name may stay on a registration when it is on `## Allowed names` in `SPEC.md` (for example
`NATS_URL`, `RAVI_LOG_LEVEL`), when it is a runtime-context name sent empty, or when PM2 adds it (`PM2_USAGE`, `PWD`,
`unique_id`, the process name). A name from `.env` or a credential exported in the shell that is none of these should
not be on a registration created or recreated by this release.

For the daemon only, `NODE_EXTRA_CA_CERTS` may also appear. Set it to an absolute path in the installation's
`.env` before creating the registration. Recreate the daemon and save after changing or removing that path.
Starting an existing stopped entry with `pm2 start ravi` reuses its saved environment. Follow the restart and
save steps below to replace it. A shell export alone does not configure the managed daemon's trust roots.

## Rolling back to an earlier release

When you execute a rollback with `ravi update --rollback --execute`, the previous release runs its own
`daemon start`. If that release filters out `NODE_EXTRA_CA_CERTS`, the new PM2 registration loses the CA path
even when it remains in the installation's `.env`. Connections that depend on that private CA can fail.

## Before the first restart on this release

A value exported only in the shell that restarts Ravi (not in `<state dir>/.env`, not on the allowed list) stops
reaching the daemon and the runner. Read the names above and move to `<state dir>/.env` every one the daemon or its
agents need. Check at least:

- security and availability policy: `RAVI_REQUIRE_PRIVATE_NATS`, `RAVI_HTTP_PORT`, `RAVI_HTTP_HOST` and the gateway's
  bind, network and CORS settings, webhook secrets;
- features switched on by an environment flag or path, and timeouts: any other `RAVI_*` listed (for example
  `RAVI_HUMAN_BRIDGE`, `RAVI_IDENTITYD_RUNTIME_SOCKET`, `RAVI_RUNTIME_*_MS`);
- credentials resolved from the environment: `env:` bindings of runtime credentials (for example `ANTHROPIC_API_KEY`),
  provider logins, Omni keys, `VAULT_ADDR` and `VAULT_TOKEN`;
- executables and models outside the default layout: `OMNI_CLI_PATH`, `RAVI_PI_COMMAND`, `RAVI_GROK_COMMAND`,
  `RAVI_MODEL`, broker socket paths;
- what agents and jobs inherit from the daemon: proxies (`HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`), certificates
  (`SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`), `GIT_*`, `JAVA_HOME`, virtualenvs and toolchains,
  `RAVI_AGENT_ENV_PASSTHROUGH` and the names it lists;
- a PM2 addressed by its own sockets or ports (`PM2_DAEMON_RPC_PORT`, `PM2_DAEMON_PUB_PORT`): move it to `PM2_HOME`
  first, or Ravi's calls reach another PM2.

## Recreate both registrations once

A registration stored before this release keeps the values PM2 stored until it is deleted and started again.

1. Read the names and note the `pm_id` of `ravi` and `ravi-channels`.
2. `ravi daemon restart -m "recreate the PM2 registration"`. With the old daemon online, the supervised restart starts a
   new registration and deletes the old one by `pm_id`. With the old daemon stopped, PM2 may instead keep the old entry
   next to the new one, or start the old entry again under the same `pm_id`; either way that entry still holds the old
   names. Read the names: if the noted `pm_id` is still listed, run this step once more now that the daemon is online.
3. `ravi channels restart`: deletes the runner's registration and starts a new one.
4. `pm2 save --force`, then `pm2 save --force` again: the first writes `dump.pm2`, the second rotates `dump.pm2.bak`.
5. Read the names on the registrations and on both dump files, and check that each file lists one `ravi` and one
   `ravi-channels`.

## A setting stopped reaching the daemon

Set it in `<state dir>/.env` for the service to read at boot. For `NODE_EXTRA_CA_CERTS`, follow
`## Installation-only daemon names` in the SPEC and recreate the daemon registration. Keep it out of the caller list.
Only a non-secret setting explicitly intended for forwarding from the shell belongs in the caller list in
`src/pm2-env-allowlist.ts` and `## Allowed names` in the SPEC.
