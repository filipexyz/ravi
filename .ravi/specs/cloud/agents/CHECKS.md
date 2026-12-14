---
id: cloud/agents
title: Cloud Agents Checks
kind: checks
domain: cloud
capability: agents
status: draft
normative: false
owners:
  - ravi-dev
---

# Cloud Agents Checks

## Client

- The client MUST call only `/api/cli/cloud-agents/...` routes, plus `GET /api/cli/link?consoleUserId=` for a run's linked contact, and MUST send the login's bearer token.
- `resolveLinkedContact` MUST read the plural `bindings` answer and MUST return a contact only when exactly one is linked; tests MUST fake that query with the plural payload the Console sends.
- An `AUTH_EXPIRED` answer MUST refresh once and retry the call.
- A run `url` on another origin MUST be dropped.
- Lowercase Console codes MUST map to the same contract codes as uppercase ones.

## Commands

- `cloud key set`, `cloud agents deploy`, `cloud runs start`, `cloud runs reply`, `cloud runs approve` and an enabling `cloud schedules add|update` MUST exit 3 without `--execute` and send no write.
- `cloud key set` MUST read stdin only with `--execute` and MUST never print the key.
- `cloud key set` MUST be refused inside an agent runtime (exit 3).
- `cloud runs approve` MUST be refused on another person's agent turn (exit 3).
- `cloud runs start` plans MUST NOT contain the prompt text.
- `cloud runs outputs --download` MUST refuse to overwrite and MUST keep files inside the folder.
- `cloud runs outputs --download` MUST refuse duplicate, case-only and file-versus-folder names with `CLOUD_OUTPUT_NAME_CONFLICT` before writing anything.
- Every command's `--json` output MUST validate against its `@Returns` schema.

## Agent Definition

- Publish MUST reject a `cloud` block with an unknown key, a credential-like key, a URL with userinfo or query, or an out-of-range value, with `CLOUD_AGENT_DEFINITION_INVALID` (exit 2).
- Install MUST write a valid published block to the new agent's `agent.json`.
- Install MUST refuse a target folder that already has an `agent.json` (`AGENT_CWD_IN_USE`).

## Task Dispatch And Watcher

- `tasks dispatch --cloud` MUST fail with `CLOUD_AGENT_NOT_PUBLISHED` for an agent with no Library definition.
- `tasks dispatch --cloud --execute` MUST send origin `{kind:"task", sessionName, taskId}` without an installation id and record the run.
- `tasks dispatch --cloud` MUST fail with `CLOUD_TASK_SESSION_REQUIRED` when no session gets the result.
- `tasks dispatch --cloud` MUST fail with `REPORT_TARGET_NOT_FOUND` for an unknown `--report-to`, before the brake.
- A retry after a lost start response, and two concurrent `--execute` calls, MUST start one run (same idempotency key).
- The watcher MUST require an exact attempt match in `runs?origin=installation`. A missing key, time or task id alone cannot resolve uncertainty.
- The watcher MUST skip rows of another installation or organization without a Console call and without failing the task.
- File names and error text MUST appear only inside `<result>`, one line each.
- The watcher MUST make no Console call when no task run is open.
- The watcher MUST relay each pending approval once with the approve command.
- The watcher MUST deliver a terminal run once, mark the task done or failed, then acknowledge it.
- A failed acknowledgement MUST be retried without delivering again.

- A 503 MUST retain the start key. Retrying with a different budget or local session MUST fail before dispatch.
- An expired pre-delivery lease MUST recover task completion before ACK.
- Classifying a watcher publication into a regular session MUST yield system provenance and the background lane.
- A pause committed at lease acquisition blocks completion, failure and 404.
- Check the real terminal service with equal and distinct report destinations.
  Assert background provenance for each envelope and stable IDs after failure.
- Test lease takeover before and after broker handoff, a pause during retry,
  and the old delivered-before-finish sequence with and without task completion.
- Losing the reply for approval A before B appears preserves A's ID.
- Concurrent start replies produce one progress event. A pause after POST
  returns the registered run without clearing the block.
- Restart while either recipient is unavailable, then recover it. Verify one
  handoff per confirmed destination and no ACK until both complete.
- Interrupt after the terminal commit, after topic publication, and after an
  automation. Recover a single task event ID and a single spawned follow-up.
  Reject a terminal write if its pending publication cannot be recorded.
- Remove the run after a failed send or a lost reply for success and failure.
  Assert one GET, stable status, result and publication ID across restart.
- With the fake Console, vary only the requester on retry and disconnect the
  progress publisher after registration. Do not start another run.

- Remove the sole origin, common destination or one of two sessions before
  planning and at publication. Restart repeatedly. Keep independent receipts,
  reject changed keys and ACK only after the missing session returns.
- Interrupt a ready dependent after dispatch, with and without a stored
  publication receipt. Assert a single assignment and no blind resend.
- Retain an unproven legacy delivery even when its task is missing.
- Test a second-page adoption, a fresh turn for the same verified caller,
  changed readiness during start, nullable event validation and ACK errors.
- Exercise a recipient replacement during approval retry, key/name aliases,
  archive during worker setup and backoff, and competing manual launches
  with matching and conflicting settings. Count assignments directly.

- Change the session owning a name during preparation, POST and adoption.
  Verify that approval and result cannot go to the new owner.
- Interrupt a matching manual launch after prompt publication and after topic
  handoff. Require one assignment and one event ID. Test an inherited
  worktree and a conflicting effective report filter.
- Suspend the source or recipient independently during connection and replace
  the recipient assignment or session. Require zero worker prompts for both
  automated children and dependent tasks.
- An unversioned pending plan with an empty effect list cannot authorize ACK.

- Put a conflicting origin on page four. A partial scan or a matching
  candidate alongside a conflict must leave the attempt pending.
- Remove the origin key on an active run and reassign the name. Neither
  approval nor result may reach the replacement. Lose a separate report
  reply, then rename or replace its session and check message identity.
- During a simulated idempotent worker retry, archive the recipient after
  attempt one. The guard must stop the second broker handoff.

- With neither session nor key, completed and approval runs stay active
  across ticks without a GET, transition, approval receipt, inform or ACK.
- Reassign the implicit caller name before CLI dispatch. Reject before
  preparing or starting a paid request.
- Consume the serialized watcher approval and result after the session
  disappears, the name changes owners or the owner changes at launch.
  Refuse each and never bootstrap a replacement.
- Create and rename a separate report destination through public services.
  Retry using the saved key and the same message ID after a lost reply.
