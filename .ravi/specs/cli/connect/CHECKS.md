# One-step provider connect / CHECKS

## Checks

- `bun test src/runtime/provider-connect.test.ts src/cli/commands/connect.test.ts src/cli/secret-input.test.ts`
  MUST pass after any change to this surface (in the `test:runtime-identity` shard).
- The route table built from `ConnectCommands` MUST be empty (terminal-only).
- A rejected code (401) MUST leave no slot in `.env` and no credential.
- An accepted code MUST land in `RAVI_CLAUDE_<12 hex>` with file mode `0600` and
  one credential bound `env:<slot>` → `CLAUDE_CODE_OAUTH_TOKEN` (oat) or
  `ANTHROPIC_API_KEY` (api).
- A resolution with an env that lacks the slot MUST still bind the secret; a
  non-slot name present only in the file MUST stay `missing_secret`.
- `runtime env get <slot>` MUST be redacted.
- `normalizeIntakeTarget("env:RAVI_CLAUDE_<hex>")` MUST throw `INTAKE_TARGET_INVALID`.
- Promise (B1 cut): the output names the credential, says the pool priority
  decides, that a credential outside the pool counts only if listed, and prints
  `ravi runtime credentials status`; it claims no fallback. A subscription
  outside the pool is not adopted (the key becomes the pool, as said), and a
  listed subscription below -10 loses to the key.
- Disconnect (B2): the printed commands run through the real CLI with exit 0,
  take effect with no restart, and with nothing left the next session is
  `unavailable` as the output warned; the printed restore (connect again +
  `enable`) brings it back. With another usable credential the output counts it
  and the session moves to it. Reconnecting the only credential still warns.
- Process env (B3): after connect, the caller's env has no slot; the loader
  (`applyRaviEnvFile`, both modes) drops slots from the file and from the
  inherited env; a fake `pm2` on PATH, run through `runPm2`, saves an env with
  neither the slot name nor the value, before and after a disconnect.
- Interruption (B4): slot written with no record → the retry creates exactly one
  credential; a dead writer's stamped lock + slot + no record → the retry
  reclaims the lock and connects; a running writer's stamped lock → `ENV_FILE_BUSY`,
  lock and pool untouched; a write that fails before the slot leaves the pool
  empty. The adversarial env-writer test keeps an unstamped orphan lock untouched.
- Owner (B5): the local operator connects; an agent turn, a non-owner contact's
  turn and a `RAVI_AGENT_ID` process get `OWNER_REQUIRED` before any fetch or
  write; the CLI refuses before the prompt; the owner's own direct turn passes.
- `usable` is false for an exhausted credential (N2); a slot beyond the first 500
  pool rows is found (N1); a network error's `name` never reaches the reason (N3).
- Mutants that MUST fail a test: removing the resolver slot fallback; widening it
  to every allowlisted name; writing the slot before verification; returning the
  fetch error message or name; dropping the slot from the secret-key set; removing
  `@CliOnly`; reading the file before the process value; the loader keeping
  inherited slots or copying file slots; the PM2 env keeping slots; the writer
  copying a slot into the caller env; no stale-lock reclaim; treating a running
  writer as gone; removing the owner check; counting the connected credential as
  "another usable"; `usable` ignoring exhausted; looking up only the first 500
  rows; printing a daemon restart in the disconnect.
