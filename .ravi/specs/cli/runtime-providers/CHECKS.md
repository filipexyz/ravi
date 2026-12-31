# Runtime provider auth agent-first CLI contract / CHECKS

## Checks

- `runtime providers claude configure --token <oauth token> --json` MUST
  persist `CLAUDE_CODE_OAUTH_TOKEN`, add a `claude-oauth` credential, and MUST
  NOT echo the token in stdout or the credential payload.
- The same command with an Anthropic API key (`sk-ant-api03-…`, `sk-ant-usr-…`)
  MUST add an `api-key` credential bound to `ravi-secret:` with priority -10,
  MUST NOT write `ANTHROPIC_API_KEY` to the env file or to `process.env`, and
  a session start resolving with an empty environment MUST get the key.
- An API key value with a space, line break, control or non-ASCII character,
  under 20 characters, over 512 bytes, or with the `sk-ant-oat` prefix MUST
  exit 2 with `USAGE_ERROR`, write no credential and no store file, and not
  echo the value.
- A new credential under a renamed credential's old label MUST NOT change the
  renamed credential's key.
- A rotation MUST apply the given `agents`, keep them when omitted, make a
  credential left `invalid` by a 401 resolvable again, and keep a disabled
  credential disabled.
- After a rotation, a 401 recorded with the reference an older session
  resolved MUST leave the credential `healthy`; a 401 with the current
  reference MUST mark it `invalid`.
- While the configure lock is held, a configure MUST exit 2 with
  `USAGE_ERROR` (`retryable`) and write no credential and no store file.
- `--set-provider` without `agents` on a rotation MUST set the provider of
  `main` only.
- Configuring a label whose existing credential reads another source MUST exit
  2 with `USAGE_ERROR` and write nothing.
- With a usable OAuth credential and an API key for the same agent, the OAuth
  credential MUST be selected, in either configuration order.
- `--set-provider` with an unknown agent MUST exit 1 with `AGENT_NOT_FOUND`
  and leave the stored key unchanged.
- Codex/Grok `login start --json` MUST return `verificationUrl` and
  `userCode` from a fake `--device-auth` helper.
- `login status` after `auth.json` appears MUST report `authorized`.
- `login complete` MUST create a provider-native runtime credential
  (Codex: `codex-profile` / CODEX_HOME; Grok: `--auth-profile`).
- `login complete` while pending MUST exit 1 with `LOGIN_NOT_READY`.
- `login status plogin_missing --json` MUST exit 1 with `LOGIN_NOT_FOUND`.
- Gateway route table MUST include the nine `/api/v1/runtime/providers/...`
  paths listed in SPEC.md.
- `bun test src/runtime/provider-device-login.test.ts src/cli/commands/runtime-providers.test.ts src/runtime/runtime-secret-store.test.ts src/runtime/runtime-request-builder.local-secret.test.ts`
  SHOULD pass after any change to this surface.
