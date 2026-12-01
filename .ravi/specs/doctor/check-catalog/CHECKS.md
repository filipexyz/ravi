# Doctor Check Catalog Checks

## Catalog Validation

After changing the catalog:

```bash
ravi specs sync --json
ravi specs get doctor/check-catalog --mode full --json
```

## Required Initial Findings

The implementation MUST be able to emit these finding ids:

```text
apps.manifest.invalid
apps.registry.meta_only
specs.draft_applies_to_production
skills.spec_reference_missing
sdk.returns.missing_public
sdk.returns.weak_public_new
permissions.command_mutation_unclassified
permissions.command_mutation_without_permission
permissions.provider_runtime_default_chain
permissions.provider_runtime_boundaries
permissions.local_operator_explicit
permissions.runtime_bootstrap_scope
costs.pricing_unpriced_usage
costs.pricing_catalog_stale
costs.event_incomplete_usage
costs.event_pricing_inconsistent
runtime.daemon_offline
runtime.bundle_mismatch
runtime.branch_drift
runtime.dirty_worktree
runtime.schema_missing
runtime.migration_unverifiable
runtime.disk_space_low
runtime.omni_db_auth
routes.agent_missing
routes.instance_missing
routes.duplicate_effective_route
sessions.agent_missing
sessions.aborted_last_run
chats.eligible_without_route
channels.instance_disconnected
channels.instance_health_missing
channels.provider_health_unavailable
channels.inbound_actor_unresolved
channels.inbound_contact_unresolved
channels.runner_release
```

## Fixture Expectations

- A route whose `agent_id` does not exist emits `routes.agent_missing`.
- A route whose `instance_id` does not exist emits `routes.instance_missing`.
- Two routes with the same effective account/channel/pattern emit
  `routes.duplicate_effective_route`.
- A recent inbound message with no `actor_type` and no `actor_id` emits
  `channels.inbound_actor_unresolved`.
- A recent inbound user message with no contact or agent metadata emits
  `channels.inbound_contact_unresolved`.
- A channel runner whose boot receipt release differs from the daemon's emits
  `channels.runner_release` as an error, naming both releases and the restart.
- A provider/model cost row with token usage and no price emits
  `costs.pricing_unpriced_usage`.
- A new public command without a strong return schema emits
  `sdk.returns.weak_public_new`.
- A public command with no return schema emits `sdk.returns.missing_public`.
- A mutating command without explicit registry metadata emits
  `permissions.command_mutation_unclassified`.
- Provider runtime default providers and materializers emit
  `permissions.provider_runtime_default_chain`.
- Provider runtime boundary drift emits
  `permissions.provider_runtime_boundaries`.
- Hidden operator-control authorization drift emits
  `permissions.local_operator_explicit`.
- Runtime bootstrap actor/surface/admin drift emits
  `permissions.runtime_bootstrap_scope`.
- A target (cwd/temp/state) whose free space is below the critical threshold,
  or that fails the temp write/remove smoke test, emits `runtime.disk_space_low`
  at `error`.
- A target whose free space is below the operational margin emits
  `runtime.disk_space_low` at `warn`.
- Healthy free space and a passing smoke test on all targets emits
  `runtime.disk_space_low` at `pass`.
- An Omni database that lets Omni's user in without a password on any probed
  loopback address emits `runtime.omni_db_auth` as a warning with the
  scram-sha-256 remediation and the state of every address. One where an address
  asks for a password and the other refuses before authentication emits it at
  `pass`; one where an address asks for a password and the other accepts without
  one emits the warning.

- A runtime-native MCP entry that no registered server covers emits
  `mcp.native_unregistered` at `warn`, with the source path and native name
  and without the URL or any env value; once every importable entry is
  registered only the entries `ravi mcp import` cannot take stay listed; no
  native entry is a `pass`; a Codex entry whose key is not bare is a `warn`
  naming the file and the key, also once a registered server covers it,
  read from the layers the launch reads: an untrusted project file is not
  warned about, a trusted one, a trusted parent layer below the git root and
  the system file are; a Codex file the launch reads and cannot use is a
  `warn` naming it;
  `managed-mcp.json` present at the platform's path (macOS, Windows, Linux)
  is a `warn` quoting Claude Code's refusal of `--strict-mcp-config`, and
  another platform's path is not read (`src/cli/commands/doctor.test.ts`).

## False Positive Guards

- `bun test src/security/nats-url-controls.test.ts` MUST cover real TAB/LF/CR in
  schemes (including `nats:\n//`), userinfo and list boundaries, plus NUL/DEL and
  credentials demoted into path/query/fragment. URL, report and log MUST withhold
  the full input, with `unknown/refuse` and no DNS/TCP calls for those cases.
- `bun test src/security/nats-url-redaction.test.ts` MUST cover passwords ending
  in a comma, passwords with a comma and suffix, and numeric prefixes that could
  be mistaken for ports. URL, complete report and log payload MUST all withhold
  the input; no DNS/TCP probe may receive its fragments. Legitimate explicit-URL
  lists, unauthenticated bare lists and `%2C` userinfo MUST remain supported.
- `bun test src/security/nats-exposure-review.test.ts` MUST cover real TCP-probe
  EMFILE in a subprocess with a low descriptor limit, injected probe failures,
  space-containing userinfo in redaction/report/log output, the second local
  server port, and the complete IPv4-mapped loopback URL after normalization.
- The descriptor-exhaustion fixture MUST NOT run in the test runner or affect
  production processes; its subprocess MUST have a bounded lifetime.
- `bun test src/security/nats-exposure.test.ts` MUST distinguish thrown/null
  enumeration failures from a successful empty list and refuse private startup
  for the failures.
- `bun test src/security/omni-db-auth.test.ts` MUST probe a real loopback TCP
  server and cover trust, SCRAM, a pre-auth ErrorResponse, a split reply, an HTTP
  answer, nothing listening, a timeout on one localhost address, a TLS-only URL,
  an IPv4-mapped loopback host, a malformed percent escape and password or
  secret query parameters in the printed URL. AuthenticationOk on any probed address
  warns; `pass` needs every answering address to ask for a password or refuse
  before authentication. A non-PostgreSQL answer, a timeout or a TLS-only URL
  MUST stay a skipped check, never `pass`.
- `bun test src/cli/commands/doctor.test.ts` MUST cover NATS exposure and state
  directory findings with injected dependencies and preserve read-only behavior.

- Verb heuristics MUST NOT be the only evidence for an `error` permission
  finding.
- Legacy process names MUST be normalized before runtime failures are emitted.
- Disabled instances MUST NOT emit disconnected-instance errors.
- Passive or archived chats MUST NOT emit active route-missing errors.
- Zero-token cost rows MUST NOT be treated as priced token leakage.
- Draft specs MUST NOT fail doctor by default.
- `runtime.disk_space_low` MUST NOT delete, prune, vacuum, or mutate any
  pre-existing file; its only write is a self-created temp probe it removes.
- `runtime.disk_space_low` MUST NOT emit raw private paths, secrets, env
  values, or context keys in its evidence.
- A missing/not-yet-created target path MUST degrade to `warn`, not `error`.
