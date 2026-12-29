---
id: console/github-owner
title: "Scoped GitHub owner broker"
kind: capability
domain: console
capability: github-owner
status: active
normative: true
owners:
  - ravi-console
---

# Scoped GitHub owner broker

This explicitly enabled writeback capability supplements `console/github` discovery. It does not grant general GitHub access or merge authority.

`POST /api/cli/github-owner` MUST authenticate an active user CLI session and local installation, refuse unlinked contact fallback, and require current project write access and `console.projects.link`. `ravi login` enrolls each installation; `ravi link` resolves a contact's Console identity. Neither grants repository access by itself.

Use the current `CliAuthOptions` contract with `access: "write"` and the default contact actor, both initially and during reauthentication (`touch: false`). Refusing an unusable named contact is unconditional in CLI authentication; it requires no route-specific opt-in. The broker MUST NOT select the executor actor to bypass that check.

Before each GitHub mutation (including token issuance, tree, commit, ref and PR creation), the route MUST reauthenticate the same request with `touch:false` and the same strict contact actor options. The service MUST reread project access, policy and active connection and refuse changed actor, organization, local installation, project or GitHub installation identity. Revocation stops subsequent mutations; cleanup of the already issued token MUST run without requiring current caller authorization. These checks are not an atomic transaction with GitHub: a mutation already in flight may finish and already created objects/branches are not rolled back. Reconciliation of a lost provider response MUST NOT swallow a local authorization denial.

The operator MUST mount a private, read-only JSON policy at `RAVI_GITHUB_OWNER_POLICY_FILE`. Its shape is `{version:1,grants:[{organizationId,projectId,repository,allowedInstallationIds,revokedInstallationIds?}]}`. Installation grants MUST be an explicit list or the literal `"*"` to admit new installations with authorized project membership. Missing lists, empty lists, missing/invalid files, duplicate matching grants and revoked IDs MUST deny. IDs are Ravi IDs, repository is `owner/name`. Policy is reread on every operation. Revoking the Console installation also revokes this access through existing CLI authentication.

An active, centrally linked organization GitHub App connection MUST independently cover the same selected repository. App credentials remain exclusively in Console. The broker MUST mint a token restricted to that repository with Contents/PR write, and revoke it in `finally`. It MUST NOT return/log a provider token, JWT, private key, OAuth token or provider error body. The key may be mounted with `RAVI_GITHUB_APP_PRIVATE_KEY_FILE`; existing `RAVI_GITHUB_APP_PRIVATE_KEY` is accepted only on the server.

The only actions are `status` and `propose`. Status returns current default branch/SHA and actual App bot identity. Propose accepts a UUID operationId, expected default-branch SHA, title/body and at most 30 UTF-8 text files (64 KiB each, 256 KiB total). Paths MUST be relative, normalized and free of control characters, `.git`, `.github`, traversal, backslashes and symlink ancestors. Deletions and executable mode changes are excluded.

Propose MUST create an immutable tree/commit and then atomically create `owner/<local-installation-id>/<operationId>`. It MUST NOT update any existing ref, force-push, merge, or modify main/dev/default branches. Existing executable modes are preserved. The parent MUST be the caller's expected current default branch SHA on first creation. Existing operation branches MUST match the exact request digest, parent, real bot author and content-addressed tree derived again from the immutable expected base and requested files. A retry may recreate the same tree object but MUST reuse its branch, commit and PR, including after a lost response; a reused key with changed content MUST conflict. A deleted operation branch with an existing PR MUST NOT be recreated. Losing a create-ref race may leave an unreachable commit but MUST NOT overwrite the winning branch. Concurrent creation of the same PR is reconciled by querying its head.

PRs MUST be created with `draft:false`, targeting the repository's default branch. Closed/merged PRs are returned on retry, never reopened or merged. GitHub MUST choose commit author from the installation credential; the broker verifies the returned commit author against the actual bot from GET `/app` and `/users/<slug>[bot]`, and returns the actual commit name/email. It MUST NOT fabricate bot IDs/emails or accept author overrides. The caller remains responsible for submitting a justified, reviewed change; provider/API success does not approve a merge or production deployment.

The broker MUST audit allowed/denied/failed operations, excluding file contents and PR prose. Every event MUST carry the Ravi actor, installation, repository and, for a propose, the operation ID. The project MUST be on the `authorized`, `completed` and `token_revoke_failed` events, which are written after the project is resolved. A `failed` event carries the outcome and error code but not the project, even when the failure comes after the project was resolved (`src/server/console/github-owner/service.ts`); adding the already-resolved project to that event is a known gap, not part of this contract yet. No UI is added by this capability.

Tests with injected access and GitHub HTTP MUST demonstrate two installations reusing one org connection, per-installation revocation, project/repo denial, protected-branch and unsupported-operation refusal, bounded files, bot attribution, token cleanup, and retry reconciliation. Mocked tests MUST NOT be reported as live GitHub acceptance. Live acceptance requires the registered App, installation and two freshly enrolled Ravi installations; no repeated GitHub connection or credentials copied between them.
