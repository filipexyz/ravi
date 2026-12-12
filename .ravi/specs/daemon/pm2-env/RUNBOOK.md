# Daemon PM2 Environment / RUNBOOK

## After installing a release with the allowed list

1. The first `ravi daemon restart`, `ravi channels restart` or `ravi update` recreates both registrations with the
   allowed names only.
2. `dump.pm2.bak` keeps the previous dump until the next `pm2 save`. To clear it, the operator runs `pm2 save --force`
   once more.
3. To check, list names only (never print values):
   `pm2 jlist | python3 -I -c 'import json,sys; [print(p["name"], sorted(p["pm2_env"].get("env",{}))) for p in json.load(sys.stdin)]'`

## A setting stopped reaching the daemon

A value exported only in the shell that ran the restart is no longer handed to PM2. Put it in `<state dir>/.env`; the
daemon and the runner read that file at boot. If the name is a path or a flag the daemon needs before it reads the
file, add it to `src/pm2-env-allowlist.ts` and to `## Allowed names` in the SPEC, never a credential.
