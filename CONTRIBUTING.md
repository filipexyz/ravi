# Contributing to Ravi

This guide covers building Ravi from source, running the checks CI runs, and sending a pull request. To use Ravi, start at [docs.ravi.bot](https://docs.ravi.bot). Coding agents working here also load [AGENTS.md](AGENTS.md), which describes the architecture and the repository rules.

## Branches and releases

- `dev` is the default branch. Branch from it and open pull requests against it.
- Merging into `dev` (or `main`) publishes nothing. The CLI is released by `.github/workflows/release-signed.yml`: a manual dispatch from `main` that builds the chosen commit, waits for one approval, signs the catalog and publishes a GitHub Release (`next` from a commit on `dev`, `stable` from a commit on `main`; runbook `design/release-ci-operator.md`). The CLI is no longer published to npm; `@ravi-os/sdk` and `@ravi-os/voice` keep their own npm workflows.
- The CLI version is stamped into the package at release time and never committed back. Do not edit `version` in `package.json` yourself.

### npm trusted publishing setup (package owner)

Both release workflows use GitHub-hosted runners, Node 24 and pinned npm 11.21.1.
The publish job has `id-token: write`. Bun still installs and builds dependencies;
`npm publish` publishes `@ravi-os/sdk` and `@ravi-os/voice` with provenance (the CLI `ravi.bot` left npm).
The SDK and voice manifests identify this repository and its package directory for provenance.

**Manual prerequisite — Luís, or an npm maintainer who can change each package's
settings, must configure each package on npmjs.com.** This is separate from
merging a workflow change; no secret or package policy is changed by the PR.

1. `ravi.bot` (the CLI) is no longer published to npm: its releases are GitHub Releases
   signed in CI (`.github/workflows/release-signed.yml`, runbook `design/release-ci-operator.md`).
   Remove the `version.yml` trusted publisher from **Packages → ravi.bot** if it still exists.
2. Open **Packages → @ravi-os/sdk → Settings → Trusted publishing → Add trusted publisher → GitHub Actions**
   with owner `filipexyz`, repository `ravi`, filename **`sdk-release.yml`**, no environment,
   and enable **Allow npm publish** and **Allow npm dist-tag** (staged publishing is not used).
3. For **@ravi-os/voice**, the package does not exist on npm until its first publish,
   so npm has no settings page for it yet. The first release of the voice kit
   authenticates with the `NPM_TOKEN` fallback (the token must be able to publish
   under the `@ravi-os` scope). Dispatch **Voice Release** on `dev`. Then add the
   trusted publisher on **Packages → @ravi-os/voice → Settings → Trusted publishing**,
   with filename **`voice-release.yml`** and the same options, so the next releases use OIDC.
4. Arrange the first authorized release within **2 days** of creating each
   configuration. npm expires configurations that have not completed a successful
   first publish in that window. An expired configuration must be recreated.

OIDC supports `npm dist-tag` starting with npm 11.21.0 (or 12.2.0 on npm 12),
provided **Allow npm dist-tag** is enabled. That is why these workflows pin a
newer version than the 11.5.1 minimum for publishing. The existing-version branch
uses the same OIDC-first authentication as a new publish; it does not require a
permanent token exception.

During migration, the existing `NPM_TOKEN` secret remains an optional fallback,
passed only to the publish step as `NODE_AUTH_TOKEN` through setup-node's npmrc.
npm attempts OIDC first even when that token is present. Each job announces
whether fallback is available; `--loglevel verbose` exposes npm's `oidc`
diagnostic: `Successfully retrieved and set token` means OIDC was established;
an exchange failure leaves the configured token as fallback. No token value is
printed. If the token is absent, the job still attempts OIDC. Authentication and
2FA errors (including `EOTP`) fail the job; fallback does not bypass npm's token
policy. If OIDC exchange succeeds but the operation is denied, npm fails
that operation rather than retrying it with the static token.

After configuration, verify **each package** from its own authorized release:
OIDC exchange succeeds in the logs, publication/provenance succeeds, and
`npm view ravi.bot dist-tags --json` or `npm view @ravi-os/sdk dist-tags --json`
points the intended tag to the released version. `npm whoami` does not validate
trusted publishing. Only after that verification should a separately authorized
cleanup remove the static token or change publishing policies. Do not dispatch a
release merely to validate a workflow PR.

References: [npm trusted publishers](https://docs.npmjs.com/trusted-publishers/),
[OIDC dist-tags](https://docs.npmjs.com/trusted-publishers/#managing-dist-tags-with-trusted-publishing),
[setup-node trusted publishing](https://github.com/actions/setup-node/blob/main/docs/advanced-usage.md#publishing-to-npm-with-trusted-publisher-oidc).

## Prerequisites

- [Bun](https://bun.sh) (CI uses 1.3.11). Use Bun for every package operation: `bun install`, `bun add`, `bun remove`.
- git.
- For the supervised test scripts, Linux or macOS and Python 3.9+ with `waitid` or `kqueue` and descriptor-based `shutil.rmtree` (standard library only).
- For isolated foreground development: a dedicated development machine/container and a separate NATS server with JetStream. Installed services use PM2, as described in [Install Ravi](https://docs.ravi.bot/start/install).
- Optional: a Swift toolchain for `bun run test:swift-sdk`, which CI also runs.

## Set up

```bash
git clone https://github.com/filipexyz/ravi.git
cd ravi
bun install        # dependencies; the prepare script points git at .githooks/
bun run build
```

`bin/ravi` runs `dist/bundle/index.js`. In a source checkout it first rebuilds the bundle (`build:cli` and `gen:plugins`) whenever anything in `src/` or `package.json` is newer, and it refuses to run if that build fails. `RAVI_ALLOW_STALE_BUNDLE=1` skips the check. Inside the repo, prefer `./bin/ravi`, so you know which code you are running (see "CLI Runtime Hierarchy" in AGENTS.md).

Source commands must select isolated state. On a dedicated development machine/container without live credentials, use a foreground daemon with its own state and broker:

```bash
RAVI_STATE_DIR="$(mktemp -d)" bun src/cli/index.ts agents list --help
# Development broker on :4322 must use its own JetStream storage, not the live server.
state="$(mktemp -d)"
broker="nats://127.0.0.1:4322"
printf %s "$broker" > "$state/.fixture-nats-url"
RAVI_STATE_DIR="$state" NATS_URL="$broker" bun --no-env-file src/cli/index.ts daemon run
```

Stop the foreground process with Ctrl-C. Do not use checkout `daemon start`, `daemon restart`, `daemon dev` or `channels restart` for this flow: lifecycle commands address shared PM2 process names and may replace installed services. An isolated `RAVI_STATE_DIR` does not isolate PM2, broker consumers or external credentials. Do not link the checkout over the installed `ravi` command or invoke the auto-building wrapper on a production host.

## Build

```bash
bun run build
```

`build` runs `gen:commands` first (the `prebuild` script writes the barrel `src/cli/commands/index.ts`), then bundles the CLI into `dist/bundle/` (`build:cli`) and the TUI into `dist/tui/` (`build:tui`), then writes the packaged skills and plugins to `dist/bundle/internal-plugins.json` (`gen:plugins`). The barrel file is tracked in git: when adding a command file changes it, commit it. The automatic rebuild in `bin/ravi` skips `gen:commands`, so after adding a command file run `bun run gen:commands` or `bun run build`.

For foreground development, rebuild as needed and relaunch only the isolated process described above. The channel runner requires schemas prepared by a daemon of the same release, with the same state and credentials database paths.

Installed PM2 services are a separate operational flow. Their lifecycle must use the installed CLI that matches the live daemon bundle, after checking its package and process identity. Never restart them through a source checkout: restart re-registers the invoked CLI bundle, so a checkout can replace the live service before its real-state guard refuses access. Changes in this repository do not authorize a deployment or restart.

Configuration changed through the CLI (agents, instances, routes, triggers, cron) is picked up without a restart.

## Reviewing Ravi changes

Default to static review, including on resume. With reviewer context, uncertain code provenance, or missing external isolation, trusted launcher or review preload, use only existing evidence and state what remains unverified. Never remove markers to retry. A private broker only isolates the service.

Changes to the launcher, any preload or `bunfig.toml` always require static review. For other changes, the examples below require trusted code and a verified disposable external runner without operator context, credentials, processes, files or services. Resolve the launcher and all preloads from a trusted checkout of `origin/dev` outside the PR tree. The relative tool paths below refer to that checkout. If any tool is missing or its provenance is uncertain, keep the review static.

The source launcher manages one experiment per invocation. It starts an exclusive loopback JetStream server on an OS-assigned port, waits for readiness, binds the endpoint to a fresh state directory and gives the child a clean environment. It stops the server and removes that fixture on completion, including SIGINT and SIGTERM during startup (exit 130 and 143). If a running helper ignores termination, the launcher gives its direct child two seconds to exit before forcing it to stop, then awaits its exit before cleaning up. Provide trusted Bun, Git and `nats-server` in the runner. The runner may supply only `HOME`, `TMPDIR`, `PATH`, `LANG`, `LC_ALL`, `TZ`, `NODE_ENV` and `NATS_SERVER_BIN`. Use private directories, trusted executable paths and no inherited context.

Start at the root of the trusted tools checkout. Substitute the absolute path of a separate, immutable target checkout for `$TARGET` and the full head SHA verified against the PR for `$SHA`. The launcher checks the target root, HEAD and clean status, including ignored files, before startup and again before entry. Provide trusted dependencies in the target's parent directory. Test and helper paths must name tracked files relative to the target. CLI mode runs the target's `src/cli/index.ts`. Child Bun configuration and the test preload come from the tools checkout.

```bash
bun --no-env-file --preload ./src/test/review-preload.ts scripts/review-test.ts --target "$TARGET" --sha "$SHA" test src/pr/follow-broker.test.ts
bun --no-env-file --preload ./src/test/review-preload.ts scripts/review-test.ts --target "$TARGET" --sha "$SHA" cli contacts list --json
bun --no-env-file --preload ./src/test/review-preload.ts scripts/review-test.ts --target "$TARGET" --sha "$SHA" helper "$TRACKED_HELPER"
```

Each invocation is independent. Keep a multi-command experiment in one helper. Its children must run the source CLI with `--no-env-file` and the launcher's environment. Never run an installed CLI as a test subject. If the launcher or broker is unavailable, use static review and record the missing proof. Do not run untrusted changes on a live host.

Ordinary `bun test` runs offline unless the fixture selects a broker. Source code, including a checkout bundle and standalone helpers, refuses NATS before reading credentials unless a single dedicated loopback URL matches the fixture file exactly. An explicit state directory, clearing the environment or suppressing audit alone cannot isolate a broker. A suite starting its own server calls `pinFixtureNats(state, url)` with the listener it owns. The marker prevents accidental crossover. Code running as the operator can still open arbitrary network sockets.

## Test and check

If you see `REVIEW_CONTEXT_REFUSED`, switch to static review. The preload writes the diagnostic to stderr and exits the entire test process with status 1. A thrown preload exception alone can leave later files running. For changes here, verify in disposable CI that shard 4 observes zero module and test-body events on refusal and all expected events in the isolated controls for one and two files.

This also applies to authors. Even one inherited turn marker, including an empty one, stops the run before test modules load. Never clear markers to retry. If no independent isolated runner is available, use the sanctioned publication path and verify focused checks and the gate in PR CI.

```bash
bun run test          # the suite CI runs
python3 scripts/supervise-tests.py bun test <path>  # one focused file or directory
make quality          # lint + typecheck, no auto-fix (make lint, make typecheck)
bun run lint:fix      # apply Biome fixes in src/
```

- `bun run test` runs a curated list of suites and then checks generated code against the live command registry: the TypeScript SDK, `docs/openapi.json`, `openapi.json`, and the Swift and Dart SDKs. A plain `bun test` with no path runs every test file, which is not what CI runs: CI runs only the files its commands select, and a test file that no command selects fails `src/ci/test-discovery.test.ts`.
- Other entry points: `bun run test:cli-commands`, `bun run test:sdk`, `bun run test:agent-contract`, `bun run test:swift-sdk` (needs Swift), and `bun run test:live` (sets `RAVI_LIVE_TESTS=1` and calls real providers).
- Package scripts and direct Bun tests in CI use `python3 scripts/supervise-tests.py bun test ...`. Use the same prefix on focused Bun commands in checklists. The supervisor preserves streams, state selection and test status. It resets inherited `SIGCHLD` handling before launch. A cleanup failure is reported separately.
- The supervisor observes leader exit without reaping it, reserving the group ID for up to two seconds while helpers may remain. An interruption during the run or this final wait goes to the original group. If the group may still be active two seconds after forwarding, the supervisor sends it `SIGKILL` even if the leader exited first. It never signals the group after collecting the leader's status. The caller receives the original interruption.
- On Linux the supervisor registers as a child subreaper before creating a private temporary directory. Cleanup requires confirmation that no children remain, including descendants that started another session. Cancellation allows up to two additional seconds for physical exit after escalation. Helpers outside the group receive no signals. If any remain or exit cannot be confirmed, the supervisor reports why and leaves the tree alone. A replaced directory is also retained. Keep evidence outside the disposable directory.
- Without a subreaper (including macOS), the supervisor warns and keeps the caller's temporary storage. Use a private temporary directory per run. Fixture teardown still runs on ordinary exit. Only an owner that can establish the end of all users can clean up after interruption.
- The environment and CA tests keep their files inside an independent private PM2 home. Its owner checks the socket and manager identity, the stop result and process exits before removal. If the owner is killed or shutdown cannot be verified, the path in the fixture diagnostic is retained. Do not run these tests against a live installation.
- The fixture lock coordinates users of the same temporary directory. Independently launched tests have separate fixture state. Shared database schema locks follow the database path across temporary directories.
- A bare `bun test` has no such supervisor. Neither a killed supervisor nor an unsupervised process can guarantee cleanup after SIGKILL. No later run scavenges abandoned state. The trusted review sandbox and the two retained-evidence runners keep their own lifecycle.
- Tests that touch Ravi's SQLite state must isolate it with `createIsolatedRaviState()` and `cleanupIsolatedRaviState()` from `src/test/ravi-state.ts`, which point `RAVI_STATE_DIR` at a temporary directory.
- A launcher-level `RAVI_STATE_DIR` must survive fixture cleanup: later tests may open storage after the fixture closes. Run source checks with an explicit temporary state directory; on a production host also block production SQLite opens before imports. An environment override alone is not a storage access guard. `src/test/ravi-state.test.ts` covers restoration of the outer sandbox.
- Run the session-dispatcher regression with `python3 scripts/supervise-tests.py bun test --timeout 20000 --preload ./src/test/isolated-runtime-preload.ts src/runtime/session-dispatcher.test.ts`. This dedicated test process creates the outer sandbox, blocks SQLite opens under the operator's `~/.ravi` (including path aliases), and fails even when a recovery path catches the blocked-open exception. `test:runtime-host` uses this command; the preload is not a runtime storage policy.
- `src/cli/execute-consumers.test.ts` checks exact command strings in `README.md`, `AGENTS.md`, skills and docs. If you change whether a command needs `--execute`, update that test and the files it checks.

### Local Biome checks

`bun run lint`, `bun run lint:fix` and `make lint` use Node.js to run
`scripts/local-biome.mjs`. It checks the local `@biomejs/biome` and native CLI
against the version resolved in `bun.lock`. Missing or mismatched packages stop
the check. On a development machine, run `bun install --frozen-lockfile` in
that checkout to prepare it. The check never installs packages.

For individual files, use `node scripts/local-biome.mjs check src/path.ts`.
The root `biome.json` includes `src/**` with explicit exclusions. A successful
check with `--no-errors-on-unmatched` can mean zero files checked for
`apps/console/**`. Validate Console changes separately. To exercise both
cases offline after setup, run `bash scripts/check-local-biome.sh`.

## Git hooks

`bun install` sets `core.hooksPath` to `.githooks/`.

- **pre-commit** passes staged `.ts`, `.tsx`, `.js` and `.jsx` paths to `bunx biome check` directly. It still needs the correct local dependencies before committing. Without them, Bun can fetch an unrelated package named `biome`. The root include rules above still apply.
- **pre-push** runs light checks on your machine: `bun run sdk:check`, `bun run typecheck`, and `bun test` for each test file next to a file this push changes (a changed `foo.test.ts`, or `foo.test.ts`/`foo.*.test.ts` beside a changed, deleted or renamed `foo.ts`; a rename counts at both paths). The changed files are the diff from what the remote already has, or from the merge base with `origin/dev` for a new branch. With no merge base, or more than 50 selected test files, only `sdk:check` and typecheck run and the hook says the tests stay with CI. A test a `package.json` command runs with its own runner flags (`--preload`, `--timeout`, `--no-env-file`) is left to CI. It does not run `bun run build` or the whole suite: PR CI (Quality Gate) runs them as its path filters select (a documentation-only PR runs the docs tests instead of the shards). In GitHub Actions (`GITHUB_ACTIONS=true`) the hook keeps the full chain (`sdk:check`, `build`, `typecheck`, `test`), as the release jobs push with it. If the generated TypeScript SDK is stale, the hook regenerates it with `bun run sdk:generate`, leaves the changed files in your worktree and blocks the push until you commit them.

The pre-push checks clear selected runtime markers and Git's repository-local
environment variables. Test fixtures that initialize their own repositories must
not inherit the pushing checkout's `GIT_DIR`, index or worktree paths.

Never bypass the hooks with `--no-verify`, per-command `git -c core.hooksPath=/dev/null push`, or shared hook settings. Per-command bypass is still bypass even when persistent config and hook files remain unchanged.

### Real state and caller identity

There is one real state directory, not a "production environment" opt-in. Only the installed runtime registered in PM2 may initialize/migrate real state. Identity is checked through the code location, actual process/parent PID and live registration; inherited env labels or argv alone are insufficient. No new launcher flag is required.

CLI/build/test/worktree execution must select an isolated `RAVI_STATE_DIR` on the command. Missing state selection refuses before SQLite opens the real default; explicitly selecting real state does not authorize a worktree. Use the installed daemon gateway for real state. Fixture cleanup restores its enclosing state selection.

If a legitimate runtime is refused after rollout, restore the previous known-good installed package and existing launchers, recover service, then inspect package location/process registration. No environment setup order or DB rollback is introduced. See `.ravi/specs/quality/state-boundary/RUNBOOK.md`.

### Sanctioned publication on the production host

The light pre-push hook runs on the production host too, so an ordinary
`git push` with the hook active is a sanctioned way to push a branch there.
The whole suite and the build are not run locally; PR CI runs them as its path
filters select. Never push with disabled hooks.

`ravi pr publish` is that same push plus the PR: it runs one ordinary
`git push` of the exact commit (hook active, never forced), verifies the remote
tree and commit SHA against the local commit, then creates or reuses the ready
PR and registers its CI follow from a Ravi session. Record the literal
publication commands and the checks left to CI in the PR description.

Publish from the committed worktree with the installed `ravi`, in one of two ways.
A Ravi session publishes through the installed daemon gateway with the session
identity the gateway already accepted, and CI follows that session:

```bash
ravi pr publish --repo filipexyz/ravi --base dev --title "Fix description" --body-file /tmp/pr-body.md
ravi pr publish --repo filipexyz/ravi --base dev --title "Fix description" --body-file /tmp/pr-body.md --execute
```

The operator's own terminal publishes as the local operator and names the session
whose chat receives the CI follow. The flag names a destination; it grants nothing:

```bash
ravi pr publish --repo filipexyz/ravi --base dev --title "Fix description" --body-file /tmp/pr-body.md --reply-session <session>
ravi pr publish --repo filipexyz/ravi --base dev --title "Fix description" --body-file /tmp/pr-body.md --reply-session <session> --execute
```

A `ravi` run from a checkout or a worktree cannot open real state and cannot
publish. Do not point it at real state or add credentials to get around that.

The command previews by default, preserves the exact local commit/tree and
history, creates or reuses the ready PR and verifies the CI follow. It does not
run tests itself; the pre-push hook of the push does, lightly. Record focused
validation honestly and the checks left to CI. Repeat
the command to reconcile a partial result. A thread publisher hands CI to its
durable parent; never close the only recipient while its checks are pending.

Independent review belongs in the PR description. Quality Gate is the required
merge check; the retired Review Gate must not be reinstated by this workflow.

From a terminal, `PUBLICATION_SESSION_REQUIRED` means `--reply-session` is missing
or names a session with no chat destination, and `STATE_SCHEMA_NOT_READY` means the
installed daemon has not prepared state for this release: `ravi daemon restart -m "prepare state"`.

## Adding or changing a CLI command

Each command group is a class in `src/cli/commands/`, described with decorators from `src/cli/decorators.ts`. The decorated registry is the single source for the CLI, the exported tools, the HTTP gateway, OpenAPI and the generated SDKs.

```typescript
import "reflect-metadata";
import { z } from "zod";
import { Arg, Command, CommandAccess, Group, Option, Returns } from "../decorators.js";
import { contractDryRun } from "../agent-contract.js";

@Group({ name: "notes", description: "Example notes", scope: "open" })
export class NotesCommands {
  @Command({ name: "delete", description: "Delete a note" })
  @CommandAccess({ kind: "mutate", resource: "notes", action: "delete", risk: "high" })
  @Returns(z.object({ deleted: z.boolean(), id: z.string() }))
  async delete(
    @Arg("id", { description: "Note id" }) id: string,
    @Option({ flags: "--execute", description: "Actually delete; default is a dry-run (exit 3)" }) execute?: boolean,
    @Option({ flags: "--json", description: "Print raw JSON result" }) asJson?: boolean,
  ) {
    if (execute !== true) contractDryRun("notes delete", { id }, { asJson });
    // ... perform the delete, print text or JSON, and return the payload
    return { deleted: true, id };
  }
}
```

- `@Group({ name })` names the group; a dotted name such as `bases.rows` becomes the subgroup `ravi bases rows`. `scope` defaults to `admin`; `@Scope()` overrides it for one command.
- Every command needs `@CommandAccess` (kind, resource, action, risk). A command without it is denied at run time.
- Declare the return shape with `@Returns(<zod schema>)`; it feeds OpenAPI and the SDK types. Every command is a gateway and SDK command: nothing is CLI-only. A command that is a process (daemon, runner, TUI, a QR on the operator's screen) is marked `@Entrypoint({ control: "ravi <group> <command>" })`, naming the control operation a remote caller uses instead; that operation must itself be a gateway route (`src/cli/entrypoint-commands.test.ts`). `@CliOnly()` is being retired: do not add it to new commands; a sensitive command asks the owner for approval in the channel instead.
- Follow the agent-first contract in `.ravi/specs/cli/SPEC.md`: exit `0` success, `1` error, `2` usage error, `3` blocked by policy; `--json` on every command; failures through `contractFail()`. Only external, irreversible or triggered effects get the `--execute` brake (`contractDryRun()`); local reversible writes run immediately.
- `ravi skills show cli-creator` has the full walkthrough.

When you add a command or change its arguments, flags or return schema, regenerate and commit the generated files, or `bun run test` fails:

```bash
bun run sdk:generate                                   # packages/ravi-os-sdk
bun run sdk:dart:generate                              # packages/ravi-os-dart-sdk
bun src/cli/index.ts sdk swift generate                # packages/ravi-os-swift-sdk
bun run docs:openapi                                   # docs/openapi.json
bun src/cli/index.ts sdk openapi emit --out openapi.json
```

## Source layout

```
src/cli/commands/   command groups, one class per group (subgroups share their group's file)
src/cli/            decorators, registry, agent contract, command access, transports
src/daemon.ts       daemon boot: NATS, Omni, bot, gateway, runners
src/runtime/        provider adapters (claude, codex, pi, grok), dispatcher, recovery
src/router/         ravi.db schema and queries, routes, resolver, session keys
src/channels/       native channel runner; Slack in src/channels/slack/
src/omni/           Omni bridge for WhatsApp, Telegram and Discord
src/permissions/    permission provider chain, profiles, contact policies
src/approval/       approval requests and decisions
src/triggers/ src/cron/ src/heartbeat/ src/watch/ src/jobs/ src/hooks/   automation
src/pages/ src/bases/ src/cloud-auth/ src/console-scope/                 Console-backed features
src/sdk/            HTTP gateway, OpenAPI emitter, SDK codegen
src/tui/            terminal UI
src/sandbox/        E2B sandbox runs
src/ci/             the PR quality gate
src/test/           shared test helpers
tests/integration/  integration tests
packages/           generated SDKs (TypeScript, Swift, Dart)
scripts/            build and docs scripts
```

## Skills

System skills are the documentation Ravi's agents read. Each one is a folder in `src/plugins/internal/ravi-system/skills/<name>/` with a `SKILL.md` (YAML frontmatter with `name` and `description`, then Markdown) and optional files under `references/`. Skills for developing Ravi itself live in `src/plugins/internal/ravi-dev/skills/`.

- `bun run build` (its `gen:plugins` step) packages them into `dist/bundle/internal-plugins.json`. The npm package, the daemon and `./bin/ravi` all read that file; only `bun src/cli/index.ts` reads `src/plugins/internal/` directly. `./bin/ravi` regenerates it when `src/` changed, so `./bin/ravi skills show` sees an edit at once. The daemon caches the plugin snapshot it hands to providers, so for running agents, build and restart the daemon.
- Read one with `./bin/ravi skills show <name>` or `./bin/ravi skills show <name> --file references/<file>`.
- Most system skills are written in Brazilian Portuguese. Keep the language of the file you edit.
- A shipped skill must not send the reader to `.ravi/specs`, `MIGRACAO-LEDGER.md` or any other file that only exists in this repository.

## Specs

`.ravi/specs/` holds the normative rules for each area, as `<domain>/<capability>/<feature>/` folders with `SPEC.md` (frontmatter, intent, invariants) and its companions `WHY.md`, `CHECKS.md` and `RUNBOOK.md`. Specs are not shipped on npm.

```bash
./bin/ravi specs list
./bin/ravi specs get cli --mode rules        # also: full, checks, why, runbook
./bin/ravi specs new <id>                    # scaffold a new spec
./bin/ravi specs sync --json                 # re-index after editing .ravi/specs/**
```

Read the spec that governs a file before changing it (its `applies_to` frontmatter lists the paths). When you change behavior, update the spec and its `CHECKS.md` in the same pull request; reviewers check for drift in both directions.

## Documentation

The site [docs.ravi.bot](https://docs.ravi.bot) is built with Mintlify from `docs/`. `docs/docs.json` holds the navigation. Published pages are `.mdx` files with `title` and `description` frontmatter; plain `.md` files in `docs/` are internal notes kept off the site by `docs/.mintignore`. The docs describe the `dev` branch, which ships through the `next` channel of the signed GitHub Releases (`ravi update --next`).

```bash
bun run docs:dev            # regenerates docs/openapi.json, then starts the Mintlify dev server
bun run docs:check-links    # checks internal links in docs/
bun run lint:docs           # markdownlint on every .md and .mdx file
bun run check:docs          # lint:docs + docs:check-links (also: make docs-check)
```

## Pull requests

- Keep each pull request to one change. On development machines, run `bun run test` and `make quality` before pushing. On production hosts, use the focused publication path above and require the complete checks in PR CI.
- Fill in every section of [.github/PULL_REQUEST_TEMPLATE.md](.github/PULL_REQUEST_TEMPLATE.md): the objective, the problem, the solution, the practical impact, what does not change, how you validated it, the risks and how to roll it back. Follow-ups are optional. The "PR Description" check fails when a required section is missing, has less than 20 characters of content, or still contains template comments, `TODO`/`TBD` or an empty `-` bullet. Name the commands and tests you actually ran under Validation.
- CI runs build/typecheck/lint, the six `test:shard-N` slices of `bun run test` (together exactly `bun run test`), the runtime checks and the Swift SDK tests in parallel jobs, plus a quality policy on the pull request diff. Every test file must be selected by one of those commands or be listed in `src/ci/test-discovery-exclusions.ts` with a reason; `src/ci/test-discovery.test.ts` fails the gate for a file CI would never run, so a new `*.test.ts` needs a path in a `test:shard-N` script (a directory filter such as `src/watch/` covers files added later). The required `Quality Gate` check is a final job that passes only when all of them succeeded. The policy checks:
  - **Specs:** every changed spec needs valid frontmatter and its `WHY.md`, `RUNBOOK.md` and `CHECKS.md`, and `CHECKS.md` needs verifiable list items.
  - **Coverage:** a change under `src/channels/`, `src/omni/`, `src/router/`, `src/runtime/`, `src/jobs/`, `src/watch/`, `src/hooks/`, `src/session-trace/`, `src/triggers/`, `src/approval/`, `src/apps/` or `src/devin/` must include one of that area's focused test files (listed in `src/ci/quality-gate.ts`) in the same diff. Diffs that only touch docs, Markdown or `.ravi/` are exempt.
- Run the gate locally against `dev` with `git fetch origin dev && GITHUB_BASE_REF=dev bun src/ci/run-quality-gate.ts`.

The daemon is the sole owner of real-state schemas. It initializes runtime stores before serving; channels checks per-store, exact-release readiness before connecting to NATS and never migrates. Stop the old channels runner before a schema upgrade, initialize the daemon, then start channels from the same release. Starting channels first fails with `STATE_SCHEMA_NOT_READY`, without database creation or automatic repair.
