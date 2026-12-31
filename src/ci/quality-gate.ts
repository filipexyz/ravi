/**
 * CI quality gate helpers.
 *
 * Deterministic spec validation and focused runtime/consumer coverage
 * checks derived entirely from the PR diff and local ravi specs commands.
 *
 * No external secrets, APIs, or subjective judgements required.
 */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { getSpec, getSpecContext, syncSpecs } from "../specs/service.js";

const SPECS_PREFIX = ".ravi/specs/";
const REQUIRED_COMPANIONS = ["WHY.md", "RUNBOOK.md", "CHECKS.md"] as const;

/**
 * Runtime/consumer source path prefixes that require focused test coverage.
 * Each prefix maps to a list of known test file glob patterns.
 */
export const RUNTIME_PATH_MAP: Record<string, string[]> = {
  "src/channels/health.ts": ["src/channels/health.test.ts", "src/cli/commands/channels.test.ts"],
  "src/channels/runner.ts": ["src/channels/runner.test.ts", "src/db/schema-owner.test.ts"],
  // Reading one Slack file or canvas by reference: parsing, canvas text, refusals.
  "src/channels/slack/file-read.ts": ["src/channels/slack/file-read.test.ts", "src/cli/commands/slack.test.ts"],
  "src/channels/slack/socket-mode.ts": [
    "src/channels/slack/socket-mode.test.ts",
    "src/channels/slack/agent-command-invocation.test.ts",
  ],
  // The full loop of a native WhatsApp line (real components, fake WhatsApp server): its harness changes with it.
  "src/whatsapp-native-loop/": [
    "src/whatsapp-native-loop/full-loop.test.ts",
    // An app is told about a finished tool call through the real host loop (tool-after hook).
    "src/whatsapp-native-loop/app-tool-after.test.ts",
    // A Slack thread asked for from a WhatsApp DM: its completion back to WhatsApp, refused, cut, or resent after a restart.
    "src/whatsapp-native-loop/thread-return.test.ts",
  ],
  "src/channels/": [
    // Reading one Slack file or canvas by reference: parsing, canvas text, refusals.
    "src/channels/slack/file-read.test.ts",
    // The full loop of a native WhatsApp line, end to end with the real components and a fake WhatsApp server.
    "src/whatsapp-native-loop/full-loop.test.ts",
    // Where an installed runner finds the packaged sidecar, and the stable detail of a failed native start.
    "src/channels/whatsapp/protocol/package-root.test.ts",
    // The guards of an inbound WhatsApp message before routing: dedup, link flow, cloud chat.
    "src/channels/whatsapp/semantics/inbound-guards.test.ts",
    // The inbound ledger of the WhatsApp semantics layer: who the sender is and which actor the message records.
    "src/channels/whatsapp/semantics/inbound-ledger.test.ts",
    // The media of an inbound WhatsApp message: save, transcribe, describe in the prompt, recover the quoted media.
    "src/channels/whatsapp/semantics/inbound-media.test.ts",
    // WhatsApp media albums: the envelope is not a turn, and each item says its position.
    "src/channels/whatsapp/semantics/inbound-album.test.ts",
    // The edits and reactions of an inbound WhatsApp message: target, new text, inherited author, reaction ledger row.
    "src/channels/whatsapp/semantics/inbound-edit.test.ts",
    "src/channels/whatsapp/semantics/inbound-reaction.test.ts",
    // Where an inbound WhatsApp message goes: no route, subscription precedence, policy and scope gates, session commit.
    "src/channels/whatsapp/semantics/inbound-route.test.ts",
    // The text and context an inbound WhatsApp message becomes for the agent: envelope, quoted message, context, edit notice.
    "src/channels/whatsapp/semantics/inbound-prompt.test.ts",
    // The dispatch entry point of an inbound WhatsApp message: publish, pending, ignored and failed, with the transport ports.
    "src/channels/whatsapp/semantics/inbound-dispatch.test.ts",
    // The group context of an inbound WhatsApp message: name, members and the people mentioned.
    "src/channels/whatsapp/semantics/group-context.test.ts",
    "src/omni/mentions.test.ts",
    // WhatsApp identity and id normalization, transport-neutral: golden captured from the Omni consumer.
    "src/channels/whatsapp/semantics/identity.golden.test.ts",
    // A person's number another instance's agent also uses: agent-origin only with Ravi's send record (WA-3).
    "src/channels/whatsapp/semantics/identity-agent-proof.test.ts",
    "src/channels/whatsapp/agent-origin.e2e.test.ts",
    // Owner DM guard: no one else's DM lands in an agent's shared DM session, on the key the commit lands in.
    "src/channels/owner-dm-guard.test.ts",
    "src/channels/owner-dm-guard.routing.test.ts",
    // Grant requests: the Slack adapter (reach approvers, private card, click handled by the core).
    "src/channels/slack/grant-request-adapter.test.ts",
    "src/channels/whatsapp/grant-request-adapter.test.ts",
    // Decision answers on the card: the Slack form (options, confirmation, free text) and its hand-off to the core.
    "src/channels/slack/decision-answer.test.ts",
    // Option buttons on the decision card: one per option, the click checked and recorded, answered only when recorded.
    "src/channels/slack/decision-card-options.test.ts",
    "src/channels/slack/decision-card-options.real.test.ts",
    // A parent's threads: one page of a state with its totals, the full sweep, and the audit of every open thread.
    "src/channels/slack/thread-list-audit.test.ts",
    // WhatsApp sidecar protocol: the schema, its golden frames and the TypeScript mirror cannot drift apart.
    "src/channels/whatsapp/protocol/transport.v1.test.ts",
    "src/channels/whatsapp/protocol/sidecar-binary.test.ts",
    // WhatsApp native driver and its transports: lifecycle, delivery, acks and the fake the CI runs on.
    "src/channels/whatsapp/driver.test.ts",
    // WhatsApp inbound: the ack contract, the shared dedup claim, the neutral layer wiring and the shadow sink.
    "src/channels/whatsapp/inbound.test.ts",
    // Handover from the reference path to the native channel: one owner per message, no restart, with the real router database.
    "src/channels/whatsapp/handover.e2e.test.ts",
    // LEGACY bridge from the native WhatsApp driver back to the Omni consumer (off by default), until the neutral dispatcher.
    "src/channels/whatsapp/legacy-omni-bridge.test.ts",
    // The native dispatcher: the neutral dispatch published through the channel backend, picked by the channel row.
    "src/channels/whatsapp/neutral-dispatcher.test.ts",
    // The media of a native direct message: the loader over the transport, and its parity with the Omni path's prompt.
    "src/channels/whatsapp/inbound-media-loader.test.ts",
    "src/channels/whatsapp/inbound-media-parity.test.ts",
    "src/channels/whatsapp/chat-id.test.ts",
    "src/channels/whatsapp/recent-outcomes.test.ts",
    "src/channels/whatsapp/send-lanes.test.ts",
    "src/channels/whatsapp/transport/sidecar.test.ts",
    "src/channels/whatsapp/transport/fake.test.ts",
    "src/channels/whatsapp/transport/framing.test.ts",
    // Who delivers an account: the native channel mode (`active` or `shadow`) against the Omni reference path.
    "src/channels/account-resolution.test.ts",
    "src/channels/channel-mode.test.ts",
    // Shadow comparison of a native channel against its reference path: observations, report, verdict and the mode gate.
    "src/channels/shadow.test.ts",
    "src/channels/whatsapp/shadow-sink.test.ts",
    "src/channels/grant-request-cross-channel.test.ts",
    // The Slack conversation authority of the Omie read executor (turn proof, membership, capabilities).
    "src/channels/slack/omie-conversation-authority.test.ts",
    // Inactive delivery protocol/floor oracle and per-boot aggregate compatibility gate.
    "src/channels/delivery-contract.test.ts",
    "src/channels/delivery-boot.test.ts",
    "src/channels/delivery-activation.test.ts",
    "src/db/schema-owner.test.ts",
    "src/channels/presence-consumer.test.ts",
    "src/channels/backend.test.ts",
    "src/channels/health.test.ts",
    "src/channels/outbound-consumer.test.ts",
    // CHANNEL_OUTBOUND deleted under a live process: the ready cache is invalidated and the stream recreated (real nats-server).
    "src/channels/outbound-stream-recovery.test.ts",
    // Durable outbound publish outbox: retry/backoff, retention and burst coalescing.
    "src/channels/outbound-publish-outbox.test.ts",
    // The router of the three outbound media producers: who sends the file, what is refused, what the sender is told.
    "src/channels/outbound-media-router.test.ts",
    "src/channels/outbound-outcome-wait.test.ts",
    "src/channels/whatsapp/outbound-media-router.e2e.test.ts",
    // The sticker of the same path: its shared rules, and its request against the real sidecar binary (skipped where none is installed).
    "src/channels/outbound-sticker.test.ts",
    "src/channels/whatsapp/outbound-sticker.real-sidecar.test.ts",
    // Pairing a native WhatsApp account from the operator's turn: who may ask, the private code notice, the outcome.
    "src/channels/whatsapp/link-from-turn.test.ts",
    "src/channels/runtime-events.test.ts",
    "src/channels/runner.test.ts",
    "src/channels/session-prompt.test.ts",
    "src/channels/slack/media.test.ts",
    // Automatic media receipts: durable suppression recovery and no-resend ambiguity fences.
    "src/channels/slack/automatic-media-output.test.ts",
    "src/channels/slack/socket-mode.test.ts",
    // A command of the agent reached from Slack, as `#name` or as `/ravi name`: authority, one turn, no private leak.
    "src/channels/slack/agent-command-invocation.test.ts",
    // `channels start` liveness: PM2-online runner probed on its PID health subject, stale ones bounced.
    "src/channels/runner-liveness.test.ts",
    // Runner left on the previous release after a daemon restart: refused by the state guard, relaunches once.
    "src/channels/runner-release-guard.test.ts",
    // What status and doctor say about it: runner and daemon on different releases, or a runner its guard refuses.
    "src/channels/runner-release-status.test.ts",
    // `sessions attach` seeds a routed Slack channel's chat before its first message.
    "src/channels/slack/route-seeded-chat.test.ts",
    // Direct Slack sends: `ravi link` private links go out unfurl-free; author email lookup.
    "src/channels/slack/text-send.test.ts",
    // Slack Web API client: `ok: false` answers become structured SLACK_<ERROR> errors.
    "src/channels/slack/client.test.ts",
    // Private credential modals: exact destination, replay receipts and payload isolation.
    "src/channels/slack/credential-intake.test.ts",
    // Private MCP elicitation modals: the bound user, one view, one published answer, block mapping.
    "src/channels/slack/mcp-elicitation.test.ts",
    // Broker-backed Slack credentials: action and authority reach the broker.
    "src/channels/slack/credentials.test.ts",
    // Slack `/ravi`: parser and event shape, the daemon handler and its authority, response handle limits.
    "src/channels/slack/slash-commands.test.ts",
    "src/channels/slack/slash-command-handler.test.ts",
    "src/channels/slack/interactions.test.ts",
    // The retired Fechar and Parar of a thread card: a tap answers with the typed command and runs nothing.
    "src/channels/slack/thread-controls.test.ts",
    // The status shortcut on a thread: the tap, its authority and the private card it answers with.
    "src/channels/slack/thread-shortcuts.test.ts",
    // `/ravi clone`: the Slack provisioner (private channel, route, invite) and the command's words and access.
    "src/channels/slack/session-clone-provisioner.test.ts",
    "src/channels/slack/slash-command-clone.test.ts",
    "src/channels/slack/private-card.test.ts",
    "src/channels/slack/envelope-dedupe.test.ts",
    // Slack thread lifecycle: create/close, parent returns, report and thread-send orchestration.
    "src/channels/slack/thread-lifecycle.test.ts",
    "src/channels/slack/thread-turn-health.test.ts",
    // A failed thread turn shows up in the thread itself (one message, delivered by the Slack adapter).
    "src/channels/slack/thread-outcome-in-thread.test.ts",
    // Thread → parent return rule: one follow-up per turn without a return, then an Inform; any provider.
    "src/channels/slack/thread-parent-return.test.ts",
    // Stalled thread rule: an open thread with nothing running, queued or awaited is asked once, then the parent is told.
    // Waiting thread rule: the wait is visible, has a deadline per kind and is rechecked; 3 rechecks without progress tell the parent.
    "src/channels/slack/thread-stall.test.ts",
    "src/channels/slack/thread-wait.test.ts",
    // A wait whose thread's latest turn failed: the parent is reminded on a bounded, persisted schedule; nothing is woken.
    "src/channels/slack/thread-wait-blocked.test.ts",
    // The Slack adapter records the reminder's emission before it publishes it (the core rule and receipt live in src/threads).
    "src/threads/wait-blocked-admission.test.ts",
    // Automation runs shown as Slack threads: the run's own launch at materialization, never the bootstrap.
    "src/channels/slack/automation-surface.test.ts",
    // Parent-owned thread runtime options: lifecycle authorization, validation and atomic configuration.
    "src/channels/slack/thread-runtime.test.ts",
    // `create-thread` repeats: the idempotency key's request id, and the recent identical request an asker repeats.
    "src/channels/slack/thread-request-replay.test.ts",
    // Agent Markdown as Slack Block Kit: safe splits, documents as canvases or files, mrkdwn fallback.
    "src/channels/slack/markdown-layout.test.ts",
    "src/channels/slack/markdown-delivery.test.ts",
    // Thread root card and its brief: shell-typed `\n` decoded into line breaks.
    "src/channels/slack/thread-card.test.ts",
    // Default App Home: app_home_opened parsing and a valid view within Block Kit limits.
    "src/channels/slack/app-home.test.ts",
    // Owner operations Home: sections, limits and escaping (a credential label stays on one line).
    "src/channels/slack/ops-home.test.ts",
    "src/channels/slack/thread-text.test.ts",
    // Native channel readiness: broker connection, backend prerequisites, queued-but-undeliverable warnings.
    "src/channels/native-readiness.test.ts",
    // Operator control requests to the channel runner: routing, refusals, timeouts and the local-only CLI helper.
    "src/channels/control.test.ts",
    // Native WhatsApp pairing: the 0600 secret file, the pairing window state, the control actions, `ravi whatsapp pair`.
    "src/channels/whatsapp/pairing-secret.test.ts",
    "src/channels/whatsapp/control.test.ts",
    "src/cli/commands/whatsapp-pair.test.ts",
    // Subscription x route's forced session, decided once for the Slack service and the Omni consumer.
    "src/channels/subscription-precedence.test.ts",
    // What a line holds (answered retry, not accepted since): the durable registry and the WhatsApp adapter (WA-6).
    "src/channels/held-messages.test.ts",
    "src/channels/whatsapp/held-recorder.test.ts",
  ],
  "src/omni/": [
    // Every id the daemon sends through Omni goes to Ravi's send record.
    "src/omni/sender.test.ts",
    // The guards of an inbound WhatsApp message before routing: dedup, link flow, cloud chat.
    "src/channels/whatsapp/semantics/inbound-guards.test.ts",
    // The inbound ledger of the WhatsApp semantics layer: who the sender is and which actor the message records.
    "src/channels/whatsapp/semantics/inbound-ledger.test.ts",
    // The media of an inbound WhatsApp message: save, transcribe, describe in the prompt, recover the quoted media.
    "src/channels/whatsapp/semantics/inbound-media.test.ts",
    // WhatsApp media albums: the envelope is not a turn, and each item says its position.
    "src/channels/whatsapp/semantics/inbound-album.test.ts",
    // The edits and reactions of an inbound WhatsApp message: target, new text, inherited author, reaction ledger row.
    "src/channels/whatsapp/semantics/inbound-edit.test.ts",
    "src/channels/whatsapp/semantics/inbound-reaction.test.ts",
    // Where an inbound WhatsApp message goes: no route, subscription precedence, policy and scope gates, session commit.
    "src/channels/whatsapp/semantics/inbound-route.test.ts",
    // The text and context an inbound WhatsApp message becomes for the agent: envelope, quoted message, context, edit notice.
    "src/channels/whatsapp/semantics/inbound-prompt.test.ts",
    // The dispatch entry point of an inbound WhatsApp message: publish, pending, ignored and failed, with the transport ports.
    "src/channels/whatsapp/semantics/inbound-dispatch.test.ts",
    // The group context of an inbound WhatsApp message: name, members and the people mentioned.
    "src/channels/whatsapp/semantics/group-context.test.ts",
    // WhatsApp identity semantics shared with the native driver: golden captured from the Omni consumer.
    "src/channels/whatsapp/semantics/identity.golden.test.ts",
    "src/omni/workspace-inspection.test.ts",
    // The Omni consumer as the reference observer of the native shadow comparison: the observation and the single hook.
    "src/omni/shadow-reference.test.ts",
    "src/omni/consumer-shadow-reference.test.ts",
    "src/omni/consumer-context.test.ts",
    "src/omni/consumer-policy.test.ts",
    "src/omni/session-stream.test.ts",
    // Headless Omni stub: presence/renew no-ops when Omni is not installed.
    "src/omni/stub-consumer.test.ts",
    // Outbound mentions: one mention per person, and an explicit target already written in the text is not prefixed again.
    "src/omni/mentions.test.ts",
    // Omni REST client: request timeouts and the live group members endpoint behind `group info`.
    "src/omni/client.test.ts",
    // Inbound WhatsApp pipeline golden: pins what the consumer writes and publishes, for extractions out of consumer.ts.
    "src/omni/consumer-golden.test.ts",
    // Inbound dispatch golden: route, pending review, subscription precedence, gates, commands, edits and publication.
    "src/omni/consumer-dispatch-golden.test.ts",
    // Instance gating: disabled, ignored, unregistered, and accounts owned by their native channel.
    "src/omni/consumer-unregistered.test.ts",
  ],
  // GitHub Releases install/update and the first hop from a legacy install: the safety suites must keep running.
  "src/distribution/": [
    "src/distribution/legacy-record.test.ts",
    "src/distribution/legacy-proof.test.ts",
    "src/distribution/legacy-path.test.ts",
    "src/distribution/first-hop-eligibility.test.ts",
    "src/distribution/legacy-cleanup.test.ts",
    "src/distribution/legacy-sandbox.test.ts",
    "src/distribution/legacy-references.test.ts",
    // `ravi update` fetches the signed catalog: every refusal leaves the installed catalog unchanged.
    "src/distribution/catalog-fetch.test.ts",
    "src/cli/commands/github-distribution.test.ts",
    "scripts/bootstrap-env.test.ts",
  ],
  // The release guard of the daemon and runner entry, over the launcher and the effective state directory.
  "src/cli/entry-guard.ts": ["src/cli/entry-guard.test.ts", "src/db/schema-lock.test.ts"],
  "src/cli/env.ts": ["src/cli/entry-guard.test.ts", "src/db/schema-lock.test.ts"],
  "src/db.ts": ["src/db.test.ts", "src/db/journal-mode-retry.test.ts"],
  "src/db/schema-owner.ts": ["src/db/schema-owner.test.ts", "src/db/schema-lock.test.ts"],
  "src/db/schema-lock.ts": ["src/db/schema-lock.test.ts"],
  "src/db/daemon-schema-owner.ts": ["src/db/schema-lock.test.ts", "src/cli/commands/daemon-schema-cutover.test.ts"],
  "src/db/runtime-state.ts": ["src/db/schema-owner.test.ts"],
  "src/db/state-boundary.ts": ["src/router/state-boundary.test.ts"],
  // MCP registry, names, server secrets, the one authorization function and the gateway (spec mcp).
  "src/mcp/": [
    "src/mcp/names.test.ts",
    "src/mcp/registry-db.test.ts",
    "src/mcp/authorize.test.ts",
    "src/mcp/secrets.test.ts",
    "src/mcp/import.test.ts",
    // Gateway core: connections, era verdicts, catalog, result caps, trace (fixtures on SDK 2.6.0).
    "src/mcp/gateway.test.ts",
    // Login, logout, stored OAuth/bearer credentials and the locked refresh (fake authorization server).
    "src/mcp/oauth-provider.test.ts",
    // Claude facade servers: per-turn build, listing, forwarding, hook wiring, watchdog rule and trace.
    "src/mcp/claude-facade.test.ts",
    // Elicitation: who is asked, where, field by field with a review, URL consent, legacy attribution.
    "src/mcp/elicitation.test.ts",
    // Raw dispatch (tasks, uploads, SSE, 401/429) and the one input_required loop both call paths share.
    "src/mcp/raw-dispatch.test.ts",
    "src/mcp/input-loop.test.ts",
    // Background calls: detach, the follower (polls, 429, cancel, late input, restart) and delivery.
    "src/mcp/call-follower.test.ts",
    // The CLI pair (ravi mcp tools / call): the authorization matrix through the host gateway socket, Pi's dynamic tools.
    "src/cli/commands/mcp-call.test.ts",
    // Remote skills: pin without a file fetch, read with digest checks and the cache, the Library plugin and turn gate.
    "src/mcp/skills.test.ts",
    // File uploads: the files catalog, gate A and gate B, upload targets and the one retry (draft-shaped fixture).
    "src/mcp/files.test.ts",
    // The management commands (add, attach, set, show warnings and status) over the registry.
    "src/cli/commands/mcp.test.ts",
  ],
  "src/router/": [
    // session_asks: an open Ask lets the asked session answer the asker, and only answer.
    "src/sessions/ask-grants.test.ts",
    "src/cli/commands/sessions-ask-answer.test.ts",
    // Daemon/consumer initialization exercises the router's journal/schema boundary.
    "src/db/schema-owner.test.ts",
    "src/db/journal-mode-retry.test.ts",
    "src/router/state-boundary.test.ts",
    "src/channels/backend.test.ts",
    "src/channels/runtime-events.test.ts",
    "src/router/router.test.ts",
    // TTL prune: batches, yield, and the row budget an approved prune passes (maxRows).
    "src/router/ttl-prune.test.ts",
    // Ravi's send record: the provider ids its own accounts sent, read to tell an agent account from a person.
    "src/router/channel-sent-messages.test.ts",
    "src/router/chat-schema.test.ts",
    // A new group, room or channel chat is announced once (ravi.chats.created), whatever the route or policy.
    "src/router/chat-created-event.test.ts",
    "src/router/sessions.test.ts",
    "src/router/resolver.test.ts",
    // Rename reports which routes followed it; the config projection keeps each route's channel.
    "src/router/sessions.rename.test.ts",
    // Runtime override writes are configuration, not activity: updated_at stays (30/11 agents set --force incident).
    "src/router/sessions.provider-state.test.ts",
    "src/router/config.channel.test.ts",
    // An account with no instance takes its default agent and policies from its channel line (defaults.account).
    "src/router/config.account.test.ts",
    // Route-agent migration detaches inbound subscriptions so the next DM follows the new agent.
    "src/router/route-sticky-attach.test.ts",
    // Route CRUD persistence: pattern normalize, dmScope updates, soft-delete.
    "src/router/router-db.routes.test.ts",
    // Context authority metadata preserves provenance; revocations compose with caller transactions.
    "src/router/router-db.contexts.test.ts",
    // Every router statement adds to the query-time window the daemon lag report reads; expensive ones keep their call site.
    "src/router/router-db.query-time.test.ts",
    // The blocked-wait episode table: created empty on open, rows kept across a reopen, negative count refused.
    "src/router/router-db.wait-blocked.test.ts",
    // Channel compaction notices stay off unless announceCompaction is true.
    "src/router/router-db.announce-compaction.test.ts",
    // Daemon restart ledger records resume vs notice, only for published events.
    "src/router/router-db.daemon-restart.test.ts",
    // `ravi link` pending requests: each terminal transition is claimed once across daemons.
    "src/router/router-db.link-requests.test.ts",
    // Trigger session migration: drops the legacy main|isolated CHECK, keeps rows and indexes.
    "src/router/router-db.trigger-session-check.test.ts",
    // Channel handover stamp: `mode_since` moves only when the mode changes, and a revived row never inherits one.
    "src/router/router-db.channel-mode-since.test.ts",
    "src/router/router-db.retired-instance.test.ts",
    // Open channel threads own their session name: missing child and key mismatch are told apart.
    "src/router/thread-identity.test.ts",
    // Crash-recovery storage covers both the router schema and its typed runtime DAO.
    "src/runtime/crash-recovery-store.test.ts",
    // Agent delete: live contexts revoked, Library listing not inherited by a same-id agent.
    "src/router/agent-delete.test.ts",
    "src/router/agent-defaults-patch.test.ts",
    "src/router/router-db.agent-write-audit.test.ts",
    "src/runtime/session-goals.test.ts",
    // Skill-grant store (dbUpsert/List/DeleteSkillGrant*) is exercised here.
    "src/cli/commands/skills.test.ts",
    "src/runtime/allowed-skills.test.ts",
    // The held-message table of a channel line (WA-6).
    "src/router/router-db.held-messages.test.ts",
  ],
  "src/session-inbox/": ["src/session-inbox/session-inbox.test.ts"],
  "src/runtime/": [
    // The parent's durable receipt of a blocked-wait reminder, in the shared admission chain of the prompt consumer.
    "src/threads/wait-blocked-admission.test.ts",
    // The host loop fires the tool-after app hook after tool.end, never awaited (real loop, deterministic agent).
    "src/whatsapp-native-loop/app-tool-after.test.ts",
    // A live runtime counts its compactions so an app's prompt-hook block goes whole again after one.
    "src/runtime/compaction-epoch.test.ts",
    // Which abort reasons the runtime restarts, which a person or the host stopped on purpose, and which nothing recovers.
    "src/runtime/recovery-classification.test.ts",
    // What a failed turn says: the person's sentence and reason, the operator's note, the provider vs internal split.
    "src/runtime/public-failure.test.ts",
    "src/runtime/person-failure-sentence.test.ts",
    "src/runtime/delivery-queue-pending-approval.test.ts",
    "src/runtime/agent-instructions.test.ts",
    "src/runtime/delivery-queue.test.ts",
    // A native background task cut off by a restart wakes its session once at boot.
    "src/runtime/restart-background-tasks.test.ts",
    "src/runtime/ravi-rules.test.ts",
    // Person credentials: a relay made with one person's key is that person's turn, never the agent's.
    "src/runtime/person-credential.test.ts",
    // A finishing session keeps its slot until its loop restarts the stashed recovery (pool reclaimer race).
    "src/runtime/recoverable-interrupt-slot-release.test.ts",
    "src/runtime/clone-seed-effort.test.ts",
    // Agent runtime env: the provider spawn carries no daemon secret (allowlist, per-provider login).
    "src/runtime/agent-env-policy.test.ts",
    // Credential pool: the liveness probe, the select preview and a real turn ask the same question (derived upstream, secret checks).
    "src/runtime/credential-probe-parity.test.ts",
    "src/runtime/credential-store.test.ts",
    // One formatter for every human line that embeds a credential label (escape, one logical line, source sweep).
    "src/runtime/credential-label.test.ts",
    // Codex stored-session control spawns through the same env filter.
    "src/runtime/codex-control-env.test.ts",
    // Shutdown failure propagation and scoped drain evidence.
    "src/runtime/shutdown.test.ts",
    // Disk guard classification of heavy commands, including the supervised test command.
    "src/runtime/disk-guard.test.ts",
    // Restart-reason path follows the state dir; a first boot sends no restart notice.
    "src/runtime/restart-reason.test.ts",
    // Reset refusal must still settle its captured logical request under ownership fences.
    "src/runtime/host-event-loop.reset-failure.test.ts",
    // Exhausted credential cooldown ends at the provider's real reset (event, header or notice), not 24 h later.
    "src/runtime/credential-reset-time.test.ts",
    // Live account status reads each provider without spending quota; a failed read is an error state, never zero usage.
    "src/runtime/credential-live-status.test.ts",
    // An empty credential pool holds the session and resumes it when a credential is usable, without a restart.
    "src/runtime/credential-unavailable.test.ts",
    "src/runtime/credential-wait.test.ts",
    "src/runtime/credential-wait-dispatcher.test.ts",
    "src/runtime/session-launcher-credential-hold.test.ts",
    "src/runtime/retained-request-expiry.test.ts",
    // Real host/generator retention, owner and cancellation fences under memory-only isolation.
    "src/runtime/direct-interrupted-retention.test.ts",
    "src/channels/backend.test.ts",
    "src/channels/runtime-events.test.ts",
    // Signals piggyback: the transformTurnPrompt seam in the delivery queue.
    "src/signals/delivery-seam.test.ts",
    // Session inbox: deferred notices drained only by a human (or opted-in heartbeat) turn.
    "src/session-inbox/session-inbox.test.ts",
    "src/runtime/index.test.ts",
    "src/runtime/model-catalog.test.ts",
    // Fail-fast model existence (catalog-driven) on every runtime write path.
    "src/runtime/model-validation.test.ts",
    // Liveness probe: terminal turn events, timeout, credential settlement.
    "src/runtime/runtime-probe.test.ts",
    // Atomic update: validate-before-write, probe pass/fail, full rollback.
    "src/runtime/session-runtime-update.test.ts",
    "src/runtime/context-registry.test.ts",
    // Approval-only origin: never a command source; read only through approvalOrigin.
    "src/runtime/context-source.test.ts",
    // Context keys stored only as hashes: issuance, lookup, hash-as-key refusal, migration.
    "src/runtime/context-key-hash.test.ts",
    "src/runtime/crash-recovery-store.test.ts",
    // Crash recovery coordinator: default lease length, heartbeat renewal and fail-closed expiry.
    "src/runtime/crash-recovery.test.ts",
    "src/runtime/observation-plane.test.ts",
    "src/runtime/runtime-request-context.test.ts",
    // Golden of the authority a direct human turn is issued, byte for byte.
    "src/runtime/turn-authority-golden.test.ts",
    // Golden of the authority a relayed turn is issued, byte for byte.
    "src/runtime/turn-authority-relay-golden.test.ts",
    "src/runtime/turn-metadata-golden.test.ts",
    "src/runtime/context-lineage-golden.test.ts",
    // Active-turn lease: renewal, revocation on reduced authority, limited (deny_*) turns.
    "src/runtime/runtime-request-context-lifetime.test.ts",
    // Slack thread and task turns keep the verified requester for Bases.
    "src/runtime/delegated-requester.test.ts",
    // A refused relay names only the evidence it verified was missing.
    "src/runtime/handoff-diagnosis.test.ts",
    "src/runtime/runtime-request-builder.context-key.test.ts",
    // A trigger fire through the real turn start: its session, where it answers, and what Bases decides.
    "src/runtime/runtime-request-builder.trigger-owner.test.ts",
    // A secret kept on this host only through the real turn start: in the local provider's env, refused for a remote one.
    "src/runtime/runtime-request-builder.local-secret.test.ts",
    "src/runtime/runtime-request-builder.handoff-freshness.test.ts",
    "src/runtime/runtime-request-builder.held-turn-history.test.ts",
    "src/runtime/runtime-session-continuity.test.ts",
    "src/runtime/runtime-selection.test.ts",
    // Agent default vs last-used runtime_provider rematerialize.
    "src/runtime/agent-session-runtime-sync.test.ts",
    // A later thread runtime configuration survives the active provider's completion.
    "src/runtime/thread-provider-config.test.ts",
    "src/runtime/session-goals.test.ts",
    "src/runtime/session-resolver.test.ts",
    "src/runtime/session-trace.test.ts",
    // Turn provenance: the origin, the automation id and the fired event topic every trigger wake carries.
    "src/runtime/turn-provenance.test.ts",
    "src/runtime/daemon-restart-resume.test.ts",
    "src/runtime/compaction-announcement.test.ts",
    "src/runtime/codex-transport.test.ts",
    "src/runtime/prompt-subscription.test.ts",
    // Capacity refusals saved in the inbox resume once, in their session lane, or expire / are superseded.
    "src/runtime/start-admission-resume.test.ts",
    // Per-agent skill visibility: core resolution, gate, and local-skill preservation.
    "src/runtime/allowed-skills.test.ts",
    "src/runtime/skill-gate.test.ts",
    "src/runtime/claude-local-skills.test.ts",
    "src/runtime/claude-provider.test.ts",
    // Codex's own MCP servers stay off: registered-only loading per runtime (spec mcp).
    "src/runtime/codex-mcp-isolation.test.ts",
    // Chat presentation of runtime tools, MCP tools as server and tool.
    "src/runtime/tool-presentation.test.ts",
    "src/runtime/codex-provider.test.ts",
    // Ravi native tools in Claude and Codex: the short set, filtered by the turn's authority.
    "src/runtime/native-tools.test.ts",
    // Codex hooks.json: the Bash permission hook command (minimal entry, Bun guard) and its inspection.
    "src/runtime/codex-hooks.test.ts",
    "src/runtime/grok-provider.test.ts",
    "src/runtime/pi-provider.test.ts",
    "src/runtime/pi-tool-permissions.test.ts",
    // Closed-box provider auth: allowlisted env file + Codex/Grok device login.
    "src/runtime/ravi-env-file.test.ts",
    // Runtime secret store: model keys kept by Ravi, resolved at session start with no env file or restart.
    "src/runtime/runtime-secret-store.test.ts",
    "src/runtime/provider-device-login.test.ts",
    // Provider auth-stub detection on the assistant-message path.
    "src/runtime/provider-login-stub.test.ts",
    // Inactivity windows for long-running tools and their declared timeouts.
    "src/runtime/tool-liveness.test.ts",
    // First-output window and the one-time re-run of a turn whose provider stream never answered.
    "src/runtime/turn-liveness.test.ts",
    // Aviso de tool demorada: o runtime conta que está ocupado em vez de ficar mudo.
    "src/runtime/slow-tool-notice.test.ts",
    // Dispatcher abort semantics: an explicit abort cancels the running tool
    // instead of parking behind the tool barrier; only tool-result delivery defers.
    "src/runtime/session-dispatcher.test.ts",
    // Dispatch/launch prompt intake failure (no agent): durable trace, turn end, chat notice, held prompts.
    "src/runtime/intake-failure.test.ts",
    // Session last_* metadata: a relay or a thread completion addressed to the asking
    // chat (a WhatsApp DM) never moves the session's own channel.
    "src/runtime/session-launcher-metadata.test.ts",
    // Host runtime control: typed refusals, provider timeout, per-session lanes.
    "src/runtime/control-host.test.ts",
    "src/runtime/host-subscriptions.test.ts",
    // O observer de intenção é chamado de host-services.ts, e o comportamento que
    // ele garante (o que vira acompanhamento e o que não vira) é coberto aqui.
    // O call site em si ainda não tem teste de integração — está declarado como
    // risco na PR da feature.
    "src/hooks/gh-watch.test.ts",
    // Decisão de promoção de comando longo para job, aplicada por host-services.
    "src/jobs/promotion.test.ts",
    // System prompt sections mounted by capability (runtime-system-prompt.ts).
    "src/runtime/runtime-system-prompt.test.ts",
    // The Page link guard installed in host-hooks.ts PreToolUse.
    "src/hooks/pages-link-guard.test.ts",
    // The registered PreToolUse chain: tool gate, host MCP servers, Bash hook.
    "src/runtime/host-hooks.test.ts",
    // Executable approval per command: a flag line is refused without a card.
    "src/runtime/host-services.approval.test.ts",
    // A confined person's file tools through the runtime host services (Codex, Pi, Grok).
    "src/runtime/host-services.confined-files.test.ts",
    // Native tool time limit per tool (apps_run 120 s, others 60 s) and the timeout message.
    "src/runtime/host-services.dynamic-timeout.test.ts",
    // Codex features a confined person does not get, reviewed against the installed Codex.
    "src/runtime/codex-confined-features.test.ts",
    // Empty-join mash split: initials such as "R.M." stay inside one reply.
    "src/runtime/assistant-transcript.test.ts",
    // Runtime tree marks: a Bash call's leftovers end with the runtime that started them.
    "src/runtime/runtime-tree.test.ts",
  ],
  "src/jobs/": [
    "src/jobs/jobs.test.ts",
    "src/jobs/promotion.test.ts",
    // Detach por tempo: a decisão pura, o wrapper de shell de verdade (timer,
    // setsid, registro, exit code, kill) e o kill entregando desfecho.
    "src/jobs/detach.test.ts",
    "src/jobs/detach-wrapper.test.ts",
    // Leftovers of a tool call: deadline, runtime end, holder proof, fate race, redacted record.
    "src/jobs/detach-leftovers.test.ts",
  ],
  "src/watch/": [
    // Contrato: o que o connector declara suportado localmente é o que o poller
    // consegue produzir. Foi o buraco que deixou `pull_request.merged` declarado e
    // impossível de emitir.
    "src/watch/connector-contract.test.ts",
    "src/watch/local-events.test.ts",
    "src/watch/local-runner.test.ts",
    "src/watch/local-state.test.ts",
    "src/watch/operations.test.ts",
    "src/watch/events.test.ts",
    // The page comment notice is built in src/watch/page-comment.ts and read
    // by the trigger runner.
    "src/triggers/__tests__/runner-page-comment-notice.test.ts",
  ],
  "src/hooks/": [
    // Secret stripping moved from a Bash PreToolUse hook to the runtime spawn env.
    "src/runtime/agent-env-policy.test.ts",
    // The PreCompact memory agent spawns Claude Code through the same env filter.
    "src/hooks/pre-compact-spawn-env.test.ts",
    // ...and its tools are limited to Read/Edit/Write by the SDK's `tools` option plus a guard that reads the SDK's hook input.
    "src/hooks/pre-compact-tool-guard.test.ts",
    "src/hooks/gh-watch.test.ts",
    "src/hooks/gh-pr-publish.test.ts",
    "src/hooks/gh-follow-sweep.test.ts",
    // Promoção de comando longo para job: a reescrita que evita prender o turno.
    "src/hooks/jobs-promote.test.ts",
    "src/hooks/rtk-rewrite.test.ts",
    // Safe/unsafe classification that gates prompt-lane interrupts while a tool runs.
    "src/hooks/tool-safety.test.ts",
    // Ravi Page links: browser, WebFetch and shell fetches go to `ravi pages read`.
    "src/hooks/pages-link-guard.test.ts",
    // The PR read of a waiting thread: state, checks, conflict and the fingerprint the parent was told.
    "src/hooks/gh-pr-ci-state.test.ts",
  ],
  "src/pr/": [
    "src/pr/service.test.ts",
    "src/pr/journal.test.ts",
    "src/pr/context.test.ts",
    "src/pr/follow-health.test.ts",
    "src/cli/commands/pr.test.ts",
  ],
  "src/session-trace/": ["src/session-trace/session-trace.test.ts"],
  "src/triggers/": [
    // Shell triggers: operator owner, stored command and env at fire, env file outside the state dir.
    "src/triggers/__tests__/runner-shell-owner.test.ts",
    "src/triggers/__tests__/shell-env-file.test.ts",
    "src/triggers/triggers.test.ts",
    // Catalog entries: payload/schema shape for trigger-ready subjects.
    "src/triggers/__tests__/topic-catalog.test.ts",
    // Runner lifecycle against a mocked NATS stream: filters, refresh, and
    // deleted triggers that must not fire on a removed topic.
    "src/triggers/__tests__/runner-filter.test.ts",
    "src/triggers/__tests__/runner-delete.test.ts",
    // Named/templated trigger sessions: one session per resolved name, skip, per-session cooldown.
    "src/triggers/__tests__/runner-named-session.test.ts",
    // Page comment notice through the runner: anchor, author, reply and one-line
    // quoting, also for triggers saved with the old one-line template.
    "src/triggers/__tests__/runner-page-comment-notice.test.ts",
    // Cooldown off and debounce: bursts batched into one fire, held (not dropped) during cooldown.
    "src/triggers/__tests__/runner-debounce.test.ts",
    "src/triggers/__tests__/debounce.test.ts",
    "src/triggers/__tests__/session-target.test.ts",
    // Who a trigger's turns act as in Bases: the owner is written on create,
    // lost on any change its owner did not make, and admitted by the runner
    // only for the stored definition.
    "src/triggers/__tests__/ownership.test.ts",
    "src/triggers/__tests__/triggers-db.test.ts",
    "src/triggers/__tests__/runner-owner.test.ts",
    // A follow armed from a Slack thread belongs to its durable parent, so the
    // thread can close; page comment triggers an older ship left on a thread are
    // moved to the parent at boot.
    "src/triggers/page-comment-owner.test.ts",
    // `--thread`: one fire, one run in a session of its own, no source, no owner lending, returned to its parent.
    "src/triggers/__tests__/runner-thread.test.ts",
  ],
  "src/chat-commands/": [
    // Chat commands: the channel-free engine every channel's adapter feeds, and the authority it asks.
    "src/chat-commands/engine.test.ts",
    "src/sessions/clone.test.ts",
    "src/cli/commands/sessions-clone.test.ts",
    "src/cli/command-access.test.ts",
    "src/channels/slack/slash-command-handler.test.ts",
  ],
  "src/approval/": [
    // Grant requests: the channel-free core that the approval and channel code feed.
    "src/permissions/grant-requests/service.test.ts",
    // App install and trust approved by the owner in the channel, never a terminal.
    "src/permissions/grant-requests/app-requests.test.ts",
    // Operator commands (bridge, index signing) approved by the owner in the channel.
    "src/permissions/grant-requests/owner-command-requests.test.ts",
    "src/approval/service.test.ts",
    "src/approval/grantor.test.ts",
    "src/approval/decision.test.ts",
    // A revoked context held in memory no longer authorizes host tools.
    "src/runtime/context-liveness.test.ts",
    // A new message does not supersede a turn whose request waits for a click.
    "src/runtime/delivery-queue-pending-approval.test.ts",
  ],
  "src/apps/": [
    // App hooks: the manifest, the runner and the tool-after request/trace contract.
    "src/apps/hooks/tool-after.test.ts",
    "src/apps/hooks/tool-after-owner-command.test.ts",
    // Prompt hooks of apps: the cache, the one-line form of an unchanged block and the response parser.
    "src/apps/hooks/hook-cache.test.ts",
    "src/apps/hooks/prompt-preamble.test.ts",
    "src/apps/permissions.test.ts",
    "src/apps/restricted-turn.test.ts",
    "src/permissions/grant-requests/app-requests.test.ts",
    "src/cli/commands/apps-owner-request.test.ts",
    "src/permissions/grant-requests/owner-command-requests.test.ts",
    "src/cli/commands/owner-command-cli.test.ts",
    "src/apps/router.test.ts",
    "src/apps/youtube/client.test.ts",
    "src/apps/youtube/credential-authority.test.ts",
    "src/apps/omie-orders/conversation-authority.test.ts",
    // App hooks: prompt preamble, runner, bindings and the hook's own context key.
    "src/apps/hooks/prompt-preamble.test.ts",
    "src/apps/hooks/runner.test.ts",
    "src/apps/hooks/bindings.test.ts",
    "src/apps/hooks/context-key.test.ts",
  ],
  "src/apps/hooks/": [
    "src/apps/hooks/prompt-preamble.test.ts",
    "src/apps/hooks/runner.test.ts",
    "src/apps/hooks/bindings.test.ts",
    "src/apps/hooks/context-key.test.ts",
  ],
  "src/apps/router.ts": ["src/apps/router.test.ts"],
  "src/apps/youtube/": ["src/apps/youtube/client.test.ts", "src/apps/youtube/credential-authority.test.ts"],
  "src/devin/": [
    "src/devin/client.test.ts",
    "src/devin/store.test.ts",
    "src/db/schema-owner.test.ts",
    "src/db/journal-mode-retry.test.ts",
  ],
};

export interface SpecGateError {
  specId: string;
  error: string;
}

export interface SpecGateResult {
  ok: boolean;
  changedSpecIds: string[];
  syncResult: { total: number } | null;
  errors: SpecGateError[];
}

export interface CoverageGateError {
  path: string;
  prefix: string;
  message: string;
}

export interface CoverageGateExemption {
  kind: "revert";
  reason: string;
}

export interface CoverageGateResult {
  ok: boolean;
  triggeredPrefixes: string[];
  errors: CoverageGateError[];
  /**
   * Present only when the gate was explicitly exempted (for example a revert
   * PR). Never inferred from the diff shape: the caller must ask for it.
   */
  exempted?: CoverageGateExemption;
}

export interface CoverageGateOptions {
  /**
   * Explicit revert signal, supplied by the CI caller (label/title/env).
   * A revert removes source without adding focused tests, and the deleted
   * tests are invisible to `git diff --diff-filter=ACMR`.
   */
  revert?: boolean;
}

/**
 * Extract unique spec ids from a list of changed file paths.
 * Only files under `.ravi/specs/` are considered.
 * The spec id is derived from the directory path relative to `.ravi/specs/`.
 */
export function extractChangedSpecIds(changedFiles: string[]): string[] {
  const specIds = new Set<string>();

  for (const file of changedFiles) {
    const normalized = file.replace(/\\/g, "/");
    if (!normalized.startsWith(SPECS_PREFIX)) continue;

    const relative = normalized.slice(SPECS_PREFIX.length);
    const parts = relative.split("/");

    // Strip the filename to get the directory-based spec id
    if (parts.length < 2) continue; // need at least domain/file
    const dirParts = parts.slice(0, -1);

    // Spec ids are 1-3 segments deep
    if (dirParts.length < 1 || dirParts.length > 3) continue;

    specIds.add(dirParts.join("/"));
  }

  return [...specIds].sort();
}

/**
 * Check whether the diff contains only docs/spec files (no runtime source).
 */
export function isDocsOnlyDiff(changedFiles: string[]): boolean {
  return changedFiles.every((file) => {
    const normalized = file.replace(/\\/g, "/");
    return (
      normalized.startsWith("docs/") ||
      normalized.startsWith(".ravi/specs/") ||
      normalized.startsWith(".ravi/") ||
      normalized.endsWith(".md") ||
      normalized.endsWith(".mdx")
    );
  });
}

const CHECKS_VERIFIABLE_PATTERN = /^[-*]\s+.+(MUST|SHOULD|fails?|passes?|returns?|rejects?|validates?|checks?|verif)/im;

/**
 * Validate that CHECKS.md has non-empty, verifiable content.
 * Returns an error if the file is empty, whitespace-only, has no list items
 * (lines starting with `- ` or `* `), or has no verifiable criterion.
 */
function validateChecksContent(checksPath: string, specId: string): SpecGateError | null {
  const raw = readFileSync(checksPath, "utf8");
  const trimmed = raw.trim();

  if (trimmed.length === 0) {
    return { specId, error: "CHECKS.md is empty; it must contain verifiable criteria (e.g. '- Spec MUST …')" };
  }

  const lines = trimmed.split("\n").map((l) => l.trim());
  const listItems = lines.filter((l) => /^[-*]\s+/.test(l));

  if (listItems.length === 0) {
    return {
      specId,
      error:
        "CHECKS.md has no verifiable criteria; add list items with actionable checks (e.g. '- Spec MUST validate kind')",
    };
  }

  if (!CHECKS_VERIFIABLE_PATTERN.test(trimmed)) {
    return {
      specId,
      error:
        "CHECKS.md has list items but none appear verifiable; each check should use MUST/SHOULD/fails/passes or similar verifiable language",
    };
  }

  return null;
}

/**
 * Run the spec validation gate against a list of changed files.
 *
 * 1. If any `.ravi/specs/**` files changed, run `syncSpecs()`.
 * 2. For each changed spec id, run `getSpec()` and `getSpecContext()` to
 *    validate structure, frontmatter, kind/depth, and companions.
 */
export function runSpecGate(changedFiles: string[], cwd?: string): SpecGateResult {
  const changedSpecIds = extractChangedSpecIds(changedFiles);
  const result: SpecGateResult = {
    ok: true,
    changedSpecIds,
    syncResult: null,
    errors: [],
  };

  if (changedSpecIds.length === 0) {
    return result;
  }

  // Run sync to validate the full spec tree
  try {
    const sync = syncSpecs({ cwd });
    result.syncResult = { total: sync.total };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    result.ok = false;
    result.errors.push({ specId: "*", error: `specs sync failed: ${message}` });
    return result;
  }

  // Validate each changed spec
  for (const specId of changedSpecIds) {
    try {
      getSpec(specId, { cwd });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result.ok = false;
      result.errors.push({ specId, error: message });
      continue;
    }

    // Validate full context (all companion files)
    try {
      getSpecContext(specId, { cwd, mode: "full" });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result.ok = false;
      result.errors.push({ specId, error: `full context: ${message}` });
    }

    // Validate checks context
    try {
      getSpecContext(specId, { cwd, mode: "checks" });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      result.ok = false;
      result.errors.push({ specId, error: `checks context: ${message}` });
    }

    // Check required companions exist and validate CHECKS.md content
    const specsRoot = resolve(cwd ?? process.cwd(), ".ravi", "specs");
    const specDir = join(specsRoot, ...specId.split("/"));
    for (const companion of REQUIRED_COMPANIONS) {
      const companionPath = join(specDir, companion);
      if (!existsSync(companionPath)) {
        result.ok = false;
        result.errors.push({
          specId,
          error: `missing required companion: ${companion}`,
        });
      } else if (companion === "CHECKS.md") {
        const checksError = validateChecksContent(companionPath, specId);
        if (checksError) {
          result.ok = false;
          result.errors.push(checksError);
        }
      }
    }
  }

  return result;
}

/**
 * Identify which runtime/consumer path prefixes are touched by the diff.
 */
export function findTriggeredPrefixes(changedFiles: string[]): string[] {
  const triggered = new Set<string>();

  for (const file of changedFiles) {
    const normalized = file.replace(/\\/g, "/");
    // Skip test files from triggering coverage requirements
    if (normalized.endsWith(".test.ts") || normalized.endsWith(".test.tsx")) continue;

    for (const prefix of Object.keys(RUNTIME_PATH_MAP)) {
      if (normalized.startsWith(prefix)) {
        triggered.add(prefix);
      }
    }
  }

  return [...triggered].sort();
}

/**
 * Run the focused coverage gate against a list of changed files.
 *
 * For each triggered runtime/consumer prefix, verify that at least one
 * known test file for that prefix appears in the changed files (test was
 * updated or added alongside source). Existence on disk alone is not
 * sufficient — the diff must include the focused test.
 */
export function runCoverageGate(
  changedFiles: string[],
  _cwd?: string,
  opts: CoverageGateOptions = {},
): CoverageGateResult {
  const triggeredPrefixes = findTriggeredPrefixes(changedFiles);
  const result: CoverageGateResult = {
    ok: true,
    triggeredPrefixes,
    errors: [],
  };

  if (triggeredPrefixes.length === 0 || isDocsOnlyDiff(changedFiles)) {
    return result;
  }

  for (const prefix of triggeredPrefixes) {
    const testFiles = RUNTIME_PATH_MAP[prefix];
    if (!testFiles || testFiles.length === 0) continue;

    const hasTestInDiff = testFiles.some((testFile) => changedFiles.some((f) => f.replace(/\\/g, "/") === testFile));

    if (!hasTestInDiff) {
      result.ok = false;
      result.errors.push({
        path: prefix,
        prefix,
        message: `Runtime/consumer path '${prefix}' changed but no focused test in the diff. Expected one of: ${testFiles.join(", ")}`,
      });
    }
  }

  // Revert exemption: explicit opt-in only, and only when the gate actually
  // failed. A revert deletes the feature and its focused tests, so no test
  // file ever shows up in the diff (deletions are filtered out upstream).
  if (!result.ok && opts.revert === true) {
    const failedPrefixes = result.errors.map((error) => error.prefix);
    return {
      ok: true,
      triggeredPrefixes,
      errors: [],
      exempted: {
        kind: "revert",
        reason: `Revert PR: ${failedPrefixes.join(", ")} changed without a focused test in the diff; a revert removes source and its tests instead of adding coverage. Exemption requested explicitly by the CI caller.`,
      },
    };
  }

  return result;
}

/**
 * Run both gates and return a combined result.
 */
export function runQualityGate(
  changedFiles: string[],
  cwd?: string,
  opts: CoverageGateOptions = {},
): { spec: SpecGateResult; coverage: CoverageGateResult; ok: boolean } {
  const spec = runSpecGate(changedFiles, cwd);
  const coverage = runCoverageGate(changedFiles, cwd, opts);
  return {
    spec,
    coverage,
    ok: spec.ok && coverage.ok,
  };
}
