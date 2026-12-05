---
id: cli/console-scope
title: "Console Scope Defaults - Checks"
kind: capability
domain: cli
capability: console-scope
status: draft
normative: false
owners:
  - ravi-dev
---

# Checks

## Agent-First CLI Contract (`ravi cloud scope`)

- `cloud scope set` and `cloud scope clear` are declared unbraked and MUST
  keep immediate-write behavior (no `--execute` requirement): they form a
  reversible local-default pair over non-secret state.
- A `ContractError` thrown inside a `cloud scope` command MUST pass through
  `runCloudScopeCommand` with its exit code intact — never rewrapped as
  `SERVER_UNAVAILABLE` by the legacy CloudAuthError funnel.
- CloudAuthError validation failures MUST preserve their stable codes under
  the global exit map (`PAYLOAD_INVALID` → `2`; only
  `WRITE_REQUIRES_EXECUTE` exits `3`).
- `bun test src/console-scope/resolver.test.ts src/cli/commands/cloud-scope.test.ts`
  SHOULD pass after any change to the scope command surface.

## Unit Coverage

- Cloud-auth profile store:
  - migrates legacy `credentials.json` into one active profile;
  - stores at most one active profile per Console URL;
  - keeps profiles isolated by organization id/slug;
  - refresh writes only the selected profile;
  - logout deletes only the selected profile unless `--all` is requested;
  - profile list JSON redacts access tokens and refresh tokens.
- Resolver order:
  - explicit input wins over all defaults;
  - runtime context wins over session/agent/workspace/global;
  - runtime context organization can select only an already-approved profile;
  - `local_project_mapping` is listed as unavailable and never selected;
  - session wins over agent;
  - agent wins over workspace;
  - workspace wins over global;
  - inside an agent, the workspace default of the agent's configured cwd wins
    over the process cwd's, so a gateway-run command resolves the agent's
    project, not the install default;
  - through the gateway, `set`, `clear`, `show`, `explain` and the commands that
    apply the project (`resolveConsoleScope`, `resolveConsoleProjectRef`) use the
    SAME cwd, `scopeCwd`: the operator's declared `x-ravi-cwd`, or, for an agent
    turn, the authenticated session workspace; an agent that declares another
    workspace's cwd keeps its own project and stays inside its Library view;
    a write that needs the cwd and has none usable fails with
    `CALLER_CWD_REQUIRED`; an absolute `--workspace` needs none; a relative or
    empty one resolves against that cwd (covered in `cloud-scope.test.ts`,
    "through the gateway", and `optional-value-options.test.ts`). The agent's
    configured cwd is tried first, so in a worktree of the agent it wins over
    the session workspace;
  - credentials supply organization only when no richer scope exists.
- Missing project for project-required commands returns `PAYLOAD_INVALID` with a
  next command and names "Project: not selected" rather than org visibility.
- Unknown/wrong project refs return `PAYLOAD_INVALID` ("was not found") with
  `ravi cloud scope set --project <project-ref>` and visible refs. They MUST
  NOT use `PROJECT_ACCESS_DENIED` or "not visible in the selected organization".
- A ref that matches a local agent id says agent refs are not Console projects.
- Remote `PROJECT_ACCESS_DENIED` and `ORG_ACCESS_DENIED` are preserved.
- `ravi login` seeds `global:default` only when exactly one project is visible
  and no install default exists. Multiple visible projects stay unselected.
- The first `ravi cloud scope set --project` seeds `global:default` if absent.
  `--global` sets or replaces the install default. New agents inherit it.
- `bun test src/console-scope/resolver.test.ts src/cli/commands/cloud-scope.test.ts`
  SHOULD pass after resolver or scope-command changes.
- `explain` output lists `local_project_mapping` as unavailable; no input
  selects it.
- `RAVI_PROJECT` compatibility works but is lower priority than explicit input
  and runtime context.
- Scope JSON output never includes access tokens, refresh tokens, context keys,
  WorkOS tokens, or provider secrets.
- Scope defaults are keyed by organization. The same session key can have one
  default for org `luis` and a different default for org `rbbt`.

## Runtime Coverage

- Runtime context metadata includes `consoleScope` when a default resolves.
- Child CLI with only `RAVI_CONTEXT_KEY` resolves the same scope.
- Refreshing a reused `agent-runtime` context updates `consoleScope` metadata
  when the session default changes.
- A slug that is not a Console project ref (the old local `rbbt`) fails
  project resolution instead of guessing remote project `rbbt`.

## Command Coverage

- `ravi cloud auth profiles list --json` shows safe metadata for all stored
  profiles.
- `ravi cloud auth profiles switch rbbt --json` changes active credentials only
  when the profile already exists.
- `ravi whoami --json` changes selected organization after profile switch.
- `ravi pages list --json` can omit project when a default is set.
- `ravi pages list --json` fails with a clear missing project message when no
  project default exists and more than one remote project is visible.
- `ravi pages create <slug> --json` uses the default project when project is
  omitted and explicit project when provided.
- `ravi pages publish <site> <target> --json` uses the default
  project when `--project` is omitted.
- `ravi bridges create --json` uses the default project when `--project` is
  omitted.
- `ravi connectors connect google --json --no-open` does not resolve a Console
  project: with or without a default project it starts the connection, and
  `--project` only prints the deprecation warning on stderr.
- `ravi sync push --json` keeps organization scope by default unless a project
  is explicitly supplied or the command opts into project defaulting.

## Manual Smoke

```bash
ravi whoami --json
ravi cloud auth profiles list --json
ravi projects list --json
ravi cloud scope set --project rbbt-lab --session ravi-console
ravi cloud scope show --json
ravi pages list --json
```

The `pages list` result should show `projectRef` matching the default project.

## Regression Smoke For RBBT Case

With current credentials selected to the personal org where `rbbt-ravi` exists
and a leftover local project row `rbbt` sits in an old `ravi.db`:

```bash
ravi projects list --json
ravi cloud scope explain --json
```

Expected:

- explain does not select local `rbbt` by slug equality;
- if no default/mapping exists, project-scoped commands fail before publish;
- after setting a session default to `rbbt-ravi`, Pages commands report
  `projectRef: "rbbt-ravi"`.

## Regression Smoke For Multi-Org Profiles

With the same local installation approved for `luis` and `rbbt`:

```bash
ravi cloud auth profiles list --json
ravi cloud auth profiles switch luis --json
ravi cloud scope set --project filipe-ai --session ravi-console
ravi cloud auth profiles switch rbbt --json
ravi cloud scope set --project rbbt-ravi --session ravi-console
ravi cloud scope show --json
```

Expected:

- active profile after switch is `rbbt`;
- scope project is `rbbt-ravi`;
- switching back to `luis` returns `filipe-ai`;
- no command output includes token values.
