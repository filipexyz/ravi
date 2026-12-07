# One-step provider connect / CHECKS

## Checks

- `bun test src/runtime/provider-connect.test.ts src/cli/commands/connect.test.ts src/cli/secret-input.test.ts`
  MUST pass after any change to this surface.
- The route table built from `ConnectCommands` MUST be empty (terminal-only).
- A rejected code (401) MUST leave no slot in `.env` and no credential.
- An accepted code MUST land in `RAVI_CLAUDE_<12 hex>` with file mode `0600` and
  one credential bound `env:<slot>` → `CLAUDE_CODE_OAUTH_TOKEN` (oat) or
  `ANTHROPIC_API_KEY` (api).
- A resolution with an env that lacks the slot (a daemon booted before the
  connect) MUST still bind the secret; a non-slot name present only in the file
  MUST stay `missing_secret`.
- `runtime env get <slot>` MUST be redacted.
- `normalizeIntakeTarget("env:RAVI_CLAUDE_<hex>")` MUST throw `INTAKE_TARGET_INVALID`.
- A value already in the resolving process MUST win over the file.
- Reconnecting a disabled credential's code MUST report `usable: false` and the
  enable command, never "vale a partir da próxima conversa".
- An API key MUST join below a subscription (priority -10 vs 0).
- Mutants that MUST fail a test: removing the resolver slot fallback; widening it
  to every allowlisted name; writing the slot before verification; returning the
  fetch error message; dropping the slot from the secret-key set; removing
  `@CliOnly`; reading the file before the process value.
