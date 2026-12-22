# Security Audit Checks

## Spec Index

```bash
ravi specs sync --json
ravi specs get security --mode full --json
```

## Implementation Validation

```bash
bun test src/security/audit.test.ts
```

- Every check in the catalog has a test that fails when the check is removed
  or inverted (mutants recorded in the PR).
- The `.env` plaintext test asserts the serialized report contains no fake
  secret value; a mutant that copies `key=value` into evidence fails it.
- A throwing dependency is reported as `skip` with the error class, and the
  serialized report does not contain the thrown message.
- `securityAuditReturnSchema.parse(report)` round-trips the report (strict
  schema, no extra fields).

## Manual Validation

On a host with agents:

```bash
ravi security audit --json | jq '.summary'
ravi security audit --json | grep -cE 'sk-|xox[abprs]-|ghp_|github_pat_|eyJ|AKIA|BEGIN '   # expect 0
```
