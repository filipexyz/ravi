# Runtime env agent-first CLI contract / CHECKS

## Checks

- `runtime env set OPENAI_API_KEY --value x --json` MUST exit 2 with
  `ENV_KEY_NOT_ALLOWED` and MUST NOT echo the value.
- `runtime env set CLAUDE_CODE_OAUTH_TOKEN --value <token> --json` MUST
  persist the token to `$RAVI_STATE_DIR/.env` with mode `0600` and return
  `value: "[REDACTED]"`.
- `runtime env get CLAUDE_CODE_OAUTH_TOKEN --json` MUST NOT contain the raw
  token.
- `runtime env unset CODEX_HOME --json` MUST remove the assignment and stay
  idempotent when the key is already absent.
- Gateway route table MUST include `/api/v1/runtime/env/set|unset|get`.
- A fixture with live daemon/runner starts older than the env write MUST emit
  warnings naming both processes and their restart commands in JSON and text;
  the secret used in the write MUST be absent from all output.
- `bun test src/runtime/ravi-env-file.test.ts src/cli/commands/runtime-env.test.ts`
  SHOULD pass after any change to this surface.

- `bun test --preload ./src/test/isolated-runtime-preload.ts src/runtime/ravi-env-file.adversarial.test.ts`
  compares sibling bytes and runs the actual extracted daemon loader with synthetic
  values; no daemon is started. Unsupported formats must remain byte-identical.
- Separate-process races must preserve both distinct keys or report conflict;
  same-key add-only has one winner. A controlled external edit must be preserved
  and cause the first writer to refuse commit.
- Symlink file/ancestor, hardlink, FIFO, writable directory/file, preexisting
  temporary/lock and directory replacement probes must leave outside files and
  modes unchanged. No real secrets or operator state may be used.
- `bun test src/runtime/ravi-env-file.test.ts` MUST prove the busy-lock message:
  the fixed Portuguese text (`ENV_FILE_BUSY_MESSAGE`, no path), naming the
  target generically, the
  "confirme antes, com os escritores parados" caveat, the unknown-origin entry,
  manual maintenance and the 0600 temporary warning; no `rm`,
  no temporary named, no secret, nothing removed, `ENV_FILE_BUSY` even for a
  symlinked lock. `src/cli/commands/runtime-env.test.ts` and
  `src/credentials/intake.test.ts` MUST prove the CLI envelope (code, exit,
  suggested action) and the intake mapping (`INTAKE_TARGET_BUSY`) unchanged, and
  that the envelope's `error.message` itself (not the whole JSON, where
  `cause` could stand in) is exactly that fixed text under state directories
  named `token=sample`, `credentials/unit`, with spaces and punctuation, 200
  characters long and, on Linux, 1500 characters long. Putting the path or the
  folder name back into the message MUST fail it.
- On macOS run fixtures under a canonical temporary root (`TMPDIR=/private/tmp`),
  since the writer deliberately rejects `/var` and `/tmp` symlink aliases.
