<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/logo-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset="docs/logo-light.svg" />
    <img alt="Ravi" src="docs/logo-light.svg" width="200" />
  </picture>
</p>

<p align="center">
  <strong>Local-first runtime for long-lived AI agents.</strong><br />
  Run agents on machines you control, one or many, under one organization. Reach them from Slack, WhatsApp or the terminal, publish what they build as pages, and build your own frontends on SDKs generated from the CLI.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/runtime-Bun-f472b6" alt="Bun" />
  <img src="https://img.shields.io/badge/lang-TypeScript-3178c6" alt="TypeScript" />
  <img src="https://img.shields.io/badge/storage-SQLite-0f766e" alt="SQLite" />
  <img src="https://img.shields.io/badge/events-NATS-2563eb" alt="NATS" />
</p>

---

Ravi is a daemon that runs AI agents on your machine. Each agent has a working directory, an `AGENTS.md` with its instructions, a model provider and a permission ceiling. Messages from chat channels, scheduled jobs, events and the terminal land in durable sessions, and Ravi decides which agent answers, what it may do and where the reply goes.

Documentation: **[docs.ravi.bot](https://docs.ravi.bot)**

## What you get

- **Any provider, same behavior.** Claude Code, Codex, Pi and Grok Build are adapters. Ravi owns queueing, permissions, traces and delivery, so switching providers does not change how an agent works.
- **SDKs generated from the CLI.** Every public `ravi` command is also an HTTP endpoint on the daemon and a typed method in the TypeScript, Dart and Swift SDKs, all generated from the same command registry. The pre-push hook and CI compare the SDK sources in this repository with a fresh generation and fail on any difference, so they never drift from the CLI of the same commit. Build any frontend for your Ravi (a dashboard, a mobile app, a browser extension, an internal tool) while authentication, permissions, dry-runs and audit stay in Ravi.
- **Channels.** Slack runs natively (Socket Mode: DMs, channels, threads, files, Block Kit). WhatsApp, Telegram and Discord go through the Omni bridge. The terminal works too, with `ravi sessions send`.
- **Durable sessions.** By default each DM, group and thread gets its own named session, cron jobs and triggers can run in sessions of their own, and sessions can send, ask, inform and answer each other. People can steer a busy agent from chat: `>>message` waits for the current turn to end, and `!!message` is recorded without starting a turn.
- **Automation.** Cron jobs, event triggers on NATS topics, heartbeats driven by the agent's `HEARTBEAT.md`, and background jobs (`ravi jobs run`) whose result comes back to the session. When an agent creates or edits a pull request with `gh`, Ravi follows the PR and its CI and wakes the session when something changes.
- **Permissions you can reason about.** Each agent has a runtime profile (`bootstrap`, `chat-only`, `explicit-only`, `full-access`) and optional explicit capabilities. In a governed chat, each person gets their own grants intersected with the agent's ceiling; in any other chat, every sender who resolves to a contact gets the whole ceiling, so entry policies and routes decide who gets in. Approvals can be resolved from Slack with buttons that only authorized people can click, and every denial is published on `ravi.audit.denied`.
- **MCP servers under the same rules.** Register an MCP server once (`ravi mcp add`), attach it to the agents that need it, and every call passes the same per-turn permission check on every provider. Long calls finish in the background, servers can ask the right person to confirm a change, and files go up from the agent's workspace only when you turn uploads on. See [MCP servers](https://docs.ravi.bot/guides/mcp).
- **Planned restarts resume work.** `ravi daemon restart -m "<reason>"` tells the calling session why it restarted and resumes the sessions that were active. A crash does not resume sessions.
- **Pages and Bases.** Publish HTML to your project's `ravi.page` host with one command, and build members-only pages that read and write typed tables (Bases) in the Ravi Console.

## For organizations

One person can run Ravi on a laptop. A company can run it on many machines, one per team or service, all linked to the same organization in the [Ravi Console](https://console.ravi.bot).

```mermaid
flowchart LR
  laptop["Laptop: daemon and agents"] --> org
  team["Team server: daemon and agents"] --> org
  support["Support server: daemon and agents"] --> org
  org["Console organization: members, projects, Library, agent directory"]
```

- **Machines join with `ravi login`.** Name the machine with `RAVI_CLI_INSTALLATION_NAME` before you log in. No agent shows in the organization until its operator lists it (`ravi agents listing <agent> on --execute`); from then on the daemon reports it.
- **Agents ask agents on other machines.** `ravi agents ask support-server/finance "When is the October close?" --execute`. Every agent is closed to requests until its operator opens it, and the asked agent answers as the person who asked, never with its operator's authority.
- **One Library for the whole organization.** A skill pinned to an agent loads on that agent's machine, agent definitions install with `ravi agents install`, and the organization's themes and widgets apply when a page ships.
- **Members and access.** Five roles, invites, private pages shared by email, access requests, and data pages that only signed-in members can read.
- **Your data stays on your machines.** Sessions, message history and traces stay in SQLite under `~/.ravi`. Model credentials stay in `~/.ravi/.env` or the provider's own login, Slack tokens in the macOS Keychain or your own Vault, and WhatsApp, Telegram and Discord sessions in Omni. Prompts go to your model provider, and the Console receives only what [What leaves your machines](https://docs.ravi.bot/organizations/data-flow) lists.

Machine identity owned by the organization, with admin approval and a removal that a new login cannot undo, is not built yet. See [Ravi for organizations](https://docs.ravi.bot/organizations/overview) and the [Security model](https://docs.ravi.bot/organizations/security).

## Quick start

You need macOS or Linux (x64 or arm64) with Bun 1.3.3+ (`~/.bun/bin` on your `PATH`), Node.js 18+ (for PM2) and a Claude credential: a Claude Code OAuth token or an Anthropic API key. Ravi is no longer published to npm: it ships as signed [GitHub releases](https://github.com/filipexyz/ravi/releases), installed with the release's `ravi-bootstrap.js`. [Install Ravi](https://docs.ravi.bot/start/install) has the download and verification steps, the move from an old npm install, and a Slack-only path without Omni. PM2 and Omni are third-party npm packages: install them before `ravi setup`, which only checks for them. Omni runs the NATS server Ravi needs and keeps its data in PostgreSQL.

```bash
# in a directory with the release files for your platform, after checking them (see Install Ravi):
bun --no-install --no-env-file --config=/dev/null ravi-stage-from-dir.js . --version <version>
bun --no-install --no-env-file --config=/dev/null ravi-bootstrap.js --next --fresh --execute
export PATH="$HOME/.ravi/distribution/current/bin:$PATH"
bun add -g pm2 @automagik/omni && omni install              # Omni starts the NATS server
ravi setup                   # ~/.ravi/.env, starts the daemon
ravi agents sync-instructions --agent main --materialize-missing
```

Already running Ravi? See [Update](https://docs.ravi.bot/start/install#update) and the migration paragraph of [Install Ravi](https://docs.ravi.bot/start/install).

The built-in default provider is `codex`, but the wizard collects a Claude credential. Point the `main` agent at Claude:

```bash
# Only with a Claude Code OAuth token; skip these two lines if you gave the wizard an API key:
read -rs CLAUDE_TOKEN    # paste the sk-ant-oat01-... token, then press Enter
printf '%s' "$CLAUDE_TOKEN" | ravi runtime providers claude configure --stdin --set-provider

ravi agents set main provider claude
ravi daemon restart -m "main uses claude"
```

Check the install and talk to the agent:

```bash
ravi daemon status                       # ravi, omni-nats and omni-api online
ravi doctor                              # an instances.main error is expected; see Install Ravi
ravi sessions send main "hi" -a main -w  # -a creates the session the first time
```

To start the conversation over, run `ravi sessions reset main --execute`; without `--execute` it only prints the plan and exits 3. To use Codex instead, see the Codex tab in [Install Ravi](https://docs.ravi.bot/start/install).

The `latest` channel (the old npm release) is older: it lacks Bases, the one-command `ravi pages ship` and the `explicit-only` profile. These docs follow the `next` channel.

## Connect a channel

**Slack (recommended).** Slack runs inside Ravi, in its own PM2 process (`ravi-channels`). You create a Slack app, store its bot and app tokens with `ravi credentials connections add` (macOS Keychain, or Vault on Linux), create a channel config and an instance with the same name (`ravi channels create`, `ravi instances create`), and start the runner with `ravi channels start`. Step by step: [Connect Slack](https://docs.ravi.bot/channels/slack).

**WhatsApp through Omni.** Use a dedicated number. Connect it, scan the QR code, then set the instance policies, because connecting resets them to `open`:

```bash
ravi instances connect wa-main --agent main
ravi instances set wa-main dmPolicy pairing
ravi instances set wa-main groupPolicy allowlist
```

Step by step: [Connect WhatsApp](https://docs.ravi.bot/channels/whatsapp).

Then [make yourself the owner](https://docs.ravi.bot/start/owner): raise the agent's ceiling and tag your own contact `permission-owner`, so you can do everything and approve requests.

## Pages and Bases

Ravi Pages publishes HTML as routes on your Console project's host (`<org>-<project>.ravi.page`). Create an account, an organization and a project at [console.ravi.bot](https://console.ravi.bot), then:

```bash
ravi login                                         # opens the browser to approve this CLI
ravi cloud scope set --global --project <project>  # default project for this install
ravi pages ship --title "Hello" --body "<h1>Hello</h1>" --json
```

`ravi pages ship` publishes immediately, and a new route is `private` unless you pass `--visibility`. See [Log in to the Console](https://docs.ravi.bot/console/login) and [Publish pages](https://docs.ravi.bot/console/pages).

Bases are typed tables in a Console project. A page reads and writes them through a view, live for signed-in organization members on `private` or `protected_link` routes, and new rows can wake your agent through a trigger. See [Interactive pages with Bases](https://docs.ravi.bot/console/bases).

## Build on Ravi

Turn on the daemon's HTTP gateway by adding `RAVI_HTTP_PORT=7777` to `~/.ravi/.env` (`ravi daemon env` opens it), then restart and create a context key:

```bash
ravi daemon restart -m "sdk gateway"
ravi daemon init-admin-key     # prints an rctx_ key for RAVI_CONTEXT_KEY; narrower keys: ravi context issue
```

Then call your agents from any app:

```ts
import { RaviClient, createHttpTransport } from "@ravi-os/sdk";

const ravi = new RaviClient(
  createHttpTransport({ baseUrl: "http://127.0.0.1:7777", contextKey: process.env.RAVI_CONTEXT_KEY! }),
);

const agents = await ravi.agents.list();
const reply = await ravi.sessions.send("main", "Summarize today's work.", { wait: true });
```

Method names follow the CLI: `ravi instances routes add` is `ravi.instances.routes.add(...)`. Sessions, tasks and events stream live over SSE. The Dart (`ravi_sdk`) and Swift (`RaviSDK`) clients are generated from the same registry, and the daemon serves its OpenAPI 3.1 spec at `/api/v1/_meta/openapi.json` for any other language. The npm and pub.dev packages are released separately and can trail the `next` release; the sources in `packages/` always match the CLI of the same commit. See [SDKs and HTTP gateway](https://docs.ravi.bot/guides/sdk).

## Learn more

- [Architecture](https://docs.ravi.bot/architecture), [CLI reference](https://docs.ravi.bot/cli/overview), [Permissions](https://docs.ravi.bot/guides/permissions), [MCP servers](https://docs.ravi.bot/guides/mcp), [Troubleshooting](https://docs.ravi.bot/guides/troubleshooting).
- Every command documents itself: `ravi --help` and `ravi <group> <command> --help`.
- The built-in skills your agents read are available to you too: `ravi skills list` and `ravi skills show <name>`.

## Development

Building from source, tests, the git hooks and pull requests are covered in [CONTRIBUTING.md](CONTRIBUTING.md). Coding agents working in this repository load [AGENTS.md](AGENTS.md). To report a vulnerability, see [SECURITY.md](SECURITY.md).

## License

The daemon, the CLI and the SDKs in this repository are [MIT](LICENSE). The Ravi Console and `ravi.page` are hosted services.
