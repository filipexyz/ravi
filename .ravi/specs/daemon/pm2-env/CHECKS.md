# Daemon PM2 Environment / CHECKS

## Checks

- `python3 scripts/supervise-tests.py bun test src/pm2-env-allowlist.test.ts src/pm2-env-allowlist-spec.test.ts` MUST pass (the second also runs in `test:docs`). Their named cases prove:
  - "keeps only the allowed names": a credential name, a shell-only key, an unlisted `RAVI_*` and a lower-case or empty
    locale name are dropped; every allowed name and an `LC_*` category are kept.
  - "an override cannot bring a value back": the test excludes its synthetic file, shell and override values under
    unlisted names; the runtime context names are present and empty.
  - "the jlist read gets only the allowed names": `pm2JlistOptions` (strict and display) carries only allowed names.
  - "every name in the list has its line in the SPEC, and no other": the list and `## Allowed names` are the same set.
  - "finds no pm2 spawn without the allowed environment": a text scan of `src/` (tests excluded) for calls that spawn
    the literal command `pm2` (`spawn`, `spawnSync`, `execSync`, `execFile`, `execFileSync`, `run`) and for spawns of an
    executable resolved by `which("pm2")` finds none without `pm2ReadEnv`, `pm2JlistOptions` or `buildPm2Env` in the
    call; the update supervisor's `run("pm2", …)` is accepted only when every `execute` passes `runtimeEnv` or a
    `buildPm2Env(...)`. It does not see a `pm2` resolved under another name.
  - "the update supervisor adds only allowed or emptied context names after the filter": the source scan recognizes
    direct writes, the tested computed-key expression, direct `Object.assign`, `Reflect.set` and
    `Object.defineProperty` calls on `runtimeEnv`, and the simple alias assignment used by the fixture.
    The check compares names; the production assignment to the context key sets an empty string.
  - "a real PM2 neither stores nor dumps the value, and the started process reads it from the file": the real-PM2
    case checks the new registration and both rotated dumps, preserves `RAVI_STATE_DIR`, and observes the probe load
    its file value. It does not run `pm2
    resurrect`, an upgrade restart that adopts a registration, or a full daemon boot.
  - The separate daemon CA test uses OpenSSL, a loopback HTTPS server and a real isolated PM2. It checks the
    environment before and after the file reload, TLS, `jlist` and `dump.pm2` on creation, recreation and resurrection.
    The `recreate` phase deletes the old registration before starting the new one. This test does not exercise
    a supervised standby started with `--force` while the old daemon is still registered.
    After removing the path and recreating the registration, the server certificate must be rejected.
    The managed runtime launcher job requires PM2 and OpenSSL and runs this file on Linux and on pull request macOS runners.
  - In the disposable launcher job, each of the two private PM2 fixtures must clean up on normal completion.
    Interrupt a Bun client with SIGKILL after its app signals readiness. Record the manager and app PIDs, their groups
    and the private socket identity. A failed stop and a false success with both processes still alive must leave the
    same home usable for a late write. Confirm both exits and removal after the owner successfully stops that instance.
    A killed owner cannot remove its fixture through the supervisor. The initial diagnostic identifies the retained home.
  - The parity test checks the installation-only name separately from the generic caller list.
- `bun test src/update-preflight.test.ts` MUST pass, including "the update supervisor keeps the caller's environment;
  only its own pm2 calls get the PM2 list". With different CA paths under the caller and target directories,
  the supervisor must preserve the caller's resolved state and register its CA only for the daemon.
- `bun test src/pm2.test.ts src/daemon-stdin.test.ts src/channels/pm2-env.test.ts` MUST pass.
- The RUNBOOK's read commands print the names the registrations and the dump files hold and give no verdict; none
  reads `.env`, which the operator opens in an editor; the comparison is manual (see the pull request for
  the run).
