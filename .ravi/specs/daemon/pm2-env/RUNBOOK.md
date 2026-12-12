# Daemon PM2 Environment / RUNBOOK

## Before the first restart on this release

A value exported only in the shell that runs `ravi daemon restart` (not in `<state dir>/.env`, not on the list in
`SPEC.md`) stops reaching the daemon and the runner. Before the first restart, list the names the current registrations
hold (names only, never values) and move to `<state dir>/.env` every one the daemon or its agents need:

`pm2 jlist | python3 -I -c 'import json,sys; [print(p["name"], sorted(p["pm2_env"].get("env",{}))) for p in json.load(sys.stdin)]'`

Check at least:

- security and availability policy: `RAVI_REQUIRE_PRIVATE_NATS`, `RAVI_HTTP_PORT`, `RAVI_HTTP_HOST` and the gateway's
  bind, network and CORS settings, webhook secrets;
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

A registration stored before this release keeps the values PM2 stored until it is deleted and started again; `pm2
start <name>` and the upgrade restart that adopts a registration do not replace them.

1. `ravi daemon restart -m "recreate the PM2 registration"` replaces the daemon's registration (the supervised
   restart starts a new one and deletes the old; the one-time upgrade from a pre-fence daemon adopts the existing one
   instead, so run this step again after it).
2. `ravi channels restart` replaces the runner's registration.
3. List the names again with the command above: each of `ravi` and `ravi-channels` must hold only names on the list
   and the emptied context names. If one still holds another name, run its step again.
4. `pm2 save --force` twice: the first writes `dump.pm2`, the second rotates `dump.pm2.bak`.
5. Check both files by name, not value: `grep -c <NAME> ~/.pm2/dump.pm2 ~/.pm2/dump.pm2.bak` (or under `PM2_HOME`)
   for a name you moved to `.env` must print 0 for each.

## A setting stopped reaching the daemon

Put it in `<state dir>/.env`; the daemon and the runner read that file at boot. If the name is a path or a flag the
daemon needs before it reads the file, add it to `src/pm2-env-allowlist.ts` and to `## Allowed names` in the SPEC,
never a credential.
