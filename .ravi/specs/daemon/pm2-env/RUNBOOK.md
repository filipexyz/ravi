# Daemon PM2 Environment / RUNBOOK

Run from the operator's terminal, with the installed CLI, in the shell that normally restarts Ravi. Names only: no step
prints a value.

## Before the first restart on this release

A value exported only in that shell (not in `<state dir>/.env`, not on the list in `SPEC.md`) stops reaching the daemon
and the runner. Before the first restart, list the names the current registrations hold and move to `<state dir>/.env`
every one the daemon or its agents need:

`pm2 jlist | python3 -I -c 'import json,sys; t=sys.stdin.read(); [print(p["name"], sorted(p["pm2_env"].get("env",{}))) for p in json.loads(t[t.index("["):])]'`

PM2 adds names of its own (`PM2_USAGE`, `PWD`, `unique_id`, the process name); they stay on every registration. Check
at least:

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

A registration stored before this release keeps the values PM2 stored until it is deleted and started again. The check
below reads the names in `<state dir>/.env`, plus any name given after the PM2 home (credentials exported only in the
shell), and reports where they remain: on the `ravi` and `ravi-channels` registrations (`pm2 jlist`) and on their
entries in `dump.pm2` and `dump.pm2.bak`. It also counts the registrations of each service and their status. It ends
with `CLEAN` or `NOT CLEAN`.

```sh
ravi_pm2_check() {
  pm2 jlist | python3 -I -c '
import json, os, sys
env_file, pm2_home, extra = sys.argv[1], sys.argv[2], sys.argv[3:]
names = set(extra)
for line in open(env_file):
    line = line.strip()
    if line and not line.startswith("#") and "=" in line:
        key = line.split("=", 1)[0].strip()
        names.add(key[7:].strip() if key.startswith("export ") else key)
services = ("ravi", "ravi-channels")
def held(entry):
    env = entry.get("env") or {}
    return sorted(names & (set(entry) | set(env)))
text = sys.stdin.read()
apps = [a for a in json.loads(text[text.index("["):]) if a.get("name") in services]
ok = True
for name in services:
    mine = [a for a in apps if a["name"] == name]
    states = [a.get("pm2_env", {}).get("status") for a in mine]
    print("jlist", name, "registrations:", len(mine), "status:", states)
    ok = ok and len(mine) == 1 and states == ["online"]
    for a in mine:
        left = held(a.get("pm2_env") or {})
        print("  pm_id", a.get("pm_id"), "names left:", left or "none")
        ok = ok and not left
for dump in ("dump.pm2", "dump.pm2.bak"):
    path = os.path.join(pm2_home, dump)
    entries = [a for a in json.load(open(path)) if a.get("name") in services] if os.path.exists(path) else []
    for a in entries:
        left = held(a)
        print(dump, a.get("name"), "names left:", left or "none")
        ok = ok and not left
print("CLEAN" if ok else "NOT CLEAN")
' "${RAVI_STATE_DIR:-$HOME/.ravi}/.env" "${PM2_HOME:-$HOME/.pm2}" "$@"
}
```

1. Paste the function above, then run `ravi_pm2_check` (add the names of credentials exported only in the shell, for
   example `ravi_pm2_check OPENROUTER_API_KEY`). Before the migration it prints `NOT CLEAN`: the names left are what
   the old registrations hold.
2. `ravi daemon restart -m "recreate the PM2 registration"`. With the daemon online, the supervised restart starts a new
   registration and deletes the old one by PM2 ID.
3. `ravi_pm2_check` again. The `ravi` line must show 1 registration, `online`, no names left. If it shows 2 (an old
   `stopped` entry survives when the old daemon was not running, or a pre-fence upgrade adopted the existing one), run
   step 2 once more now that the daemon is online, then this step. If it still shows a name left or 2 registrations,
   stop and escalate: do not repeat.
4. `ravi channels restart` (deletes the runner's registration and starts a new one).
5. `pm2 save --force`, then `pm2 save --force` again: the first writes `dump.pm2`, the second rotates `dump.pm2.bak`.
6. `ravi_pm2_check` must print `CLEAN`.

## A setting stopped reaching the daemon

Put it in `<state dir>/.env`; the daemon and the runner read that file at boot. If the name is a path or a flag the
daemon needs before it reads the file, add it to `src/pm2-env-allowlist.ts` and to `## Allowed names` in the SPEC,
never a credential.
