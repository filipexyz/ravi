# Daemon PM2 Environment / CHECKS

## Checks

- `bun test src/pm2-env-allowlist.test.ts src/pm2-env-allowlist-spec.test.ts` MUST pass (the second also runs in `test:docs`). Their named cases prove:
  - "keeps only the allowed names": a credential name, a shell-only key, an unlisted `RAVI_*` and a lower-case or empty
    locale name are dropped; every allowed name and an `LC_*` category are kept.
  - "an override cannot bring a value back": a value passed to `buildPm2Env` as an override, or present in the
    process environment as the `.env` loader leaves it, is absent; the runtime context names are present and empty.
  - "every name in the list has its line in the SPEC, and no other": the list and `## Allowed names` are the same set.
  - "finds no pm2 spawn without the allowed environment": a text scan of `src/` (tests excluded) for calls that spawn
    the literal command `pm2` (`spawn`, `spawnSync`, `execSync`, `execFile`, `execFileSync`, `run`) and for spawns of an
    executable resolved by `which("pm2")` finds none without `pm2ReadEnv`, `pm2JlistOptions` or `buildPm2Env` in the
    call; the update supervisor's `run("pm2", …)` is accepted only when every `execute` passes `runtimeEnv` or a
    `buildPm2Env(...)`. It does not see a `pm2` resolved under another name.
  - "the update supervisor adds only allowed or emptied context names after the filter": a name written into the
    supervisor's PM2 environment after `buildPm2Env` (property, string key or `Object.assign`) that is neither allowed
    nor an emptied context name is reported.
  - "a real PM2 neither stores nor dumps the value, and the started process reads it from the file": with its own
    `PM2_HOME`, a registration started by `runPm2` holds no value from `.env` or the shell in `pm2 jlist`; after the old
    registration (started with the value) is deleted and the list is saved twice, `dump.pm2` and `dump.pm2.bak` hold
    none; the started process found `RAVI_STATE_DIR` and read the value from `.env` itself. It does not run `pm2
    resurrect`, an upgrade restart that adopts a registration, or a full daemon boot.
- `bun test src/pm2.test.ts src/daemon-stdin.test.ts src/channels/pm2-env.test.ts` MUST pass.
