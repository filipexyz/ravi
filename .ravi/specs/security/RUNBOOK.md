# Security Audit Runbook

## Run

```bash
ravi security audit          # table for a person
ravi security audit --json   # typed report (schema: securityAuditReturnSchema)
```

The command needs admin (`scope: "admin"`). It changes nothing.

## Reading a finding

- `id` is stable: `<check>.<problem>`. Track a finding across runs by it.
- `evidence` names paths, env key names, agent ids, contact ids and grant
  scopes. It never contains a secret value. If you ever see one, that is a bug:
  file it with the finding id.
- `fix` is a suggestion. Apply it yourself; the audit has no `--fix`.

## Common follow-ups

- `env_file.permissions.*`: `chmod 600 ~/.ravi/.env`, replace a symlink with a
  regular file, remove extra hard links (`find / -samefile ~/.ravi/.env`).
- `credentials.local_files.unsafe_secret_file`: store the credential again with
  `ravi credentials`, then remove the bad file.
- `agents.shell_reads_secrets.*` and `network.egress_policy.no_egress_policy`:
  no setting closes these yet. Reduce exposure by keeping `full-access` to
  agents only the operator talks to.
- `grants.global_break_glass.global_break_glass`: expected for the operator's
  own contact; for anyone else, remove the tag and grant per conversation with
  `ravi permissions request full-access --chat <chat>`.

## Adding a check

Add it to `CHECKS` in `src/security/audit.ts` with a stable id, a test in
`src/security/audit.test.ts` and a mutant that the test kills, and a row in
the catalog of `SPEC.md`.
