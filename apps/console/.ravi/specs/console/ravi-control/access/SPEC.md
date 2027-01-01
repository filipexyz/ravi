---
id: console/ravi-control/access
title: "Ravi Control Access And Approvals"
kind: feature
domain: console
capability: ravi-control
feature: access
tags:
  - ravi-control
  - authorization
  - permissions
  - approvals
  - zero-trust
owners:
  - ravi-console
status: draft
normative: true
---

# Ravi Control Access And Approvals

## Product Roles

Ravi Control starts with reusable product roles:

- `Ravi Admin`: enrollment, lifecycle, backup/update, policy, and team bindings;
- `Ravi Operator`: chat, assigned work, and approved mutations;
- `Ravi Member`: chat and explicitly assigned agents/capabilities;
- `Ravi Observer`: safe read-only state and permitted history;
- `Ravi Auditor`: activity/audit read and export without execution.

Organization owner/admin MAY manage bindings but MUST NOT silently receive
unrestricted local Ravi authority. `full-access` is explicit, time-bound
break-glass only and MUST NOT be an onboarding default.

## Resource Scopes

Bindings MAY target organization, installation, project, agent, chat/session,
App/capability, automation/channel, operation risk class, or approval role.
Narrower scope wins. Project association can narrow an organization role and
cannot broaden it.

The initial product action taxonomy is:

```text
view | chat | operate | manage | approve | audit | administer
```

Console compiles product actions into canonical Ravi capabilities only for a
specific operation. Raw local capability strings remain diagnostic evidence,
not the primary role editor.

## Policy Compilation

Every authorization decision records:

- actor and source user/group/service binding;
- organization, installation, optional project, and target resource;
- product role/action and operation risk;
- compiled local Ravi capabilities;
- policy id/version/hash and decision reason;
- approval requirement and eligible reviewer rule;
- expiry and revocation state.

Policy versions are immutable. Changing bindings activates a new version and
prevents new work using an obsolete version. Long-running accepted work follows
its explicit revocation/cancellation contract; it does not inherit broader new
authority.

## Operation Grants

A grant is short-lived, signed, non-transferable, and bound to exactly one
operation, actor, organization, installation, resource, action, capability set,
risk, policy version, nonce, audience, and expiry.

The relay/runtime-control transports grants but cannot create or broaden them.
Local Ravi validates the grant and intersects it with current local authority.
Grant replay, nonce reuse, stale policy, wrong audience/scope, expiry, or local
denial is terminal.

## Approvals

- Approval requirements derive from resource, action, risk, and policy.
- The requester cannot self-approve when separation of duties is required.
- The reviewer must still hold `approve` for the exact resource at decision
  time.
- Approval expires with the operation or policy version.
- Approval grants no ambient authority and cannot authorize a different input,
  resource, or operation.
- Deny, expiry, revoke, and cancel are first-class outcomes.
- Secret-bearing approvals expose only safe summaries and references.

## Permission Explain

Authorized users receive a safe explanation answering:

- which role/binding and resource scope were evaluated;
- which product action and risk class were requested;
- which policy version compiled the decision;
- whether approval is required and who may decide;
- whether local Ravi allowed or denied;
- the safe denial source and next action.

Explain MUST NOT reveal hidden resource names, other users' private bindings,
raw tokens, secret capability arguments, or local policy content beyond the
actor's audit authority.

## Revocation And Break Glass

Membership removal, binding revoke, installation revoke, policy kill switch,
and local controller revoke MUST prevent new work immediately. Relevant live
control streams close within the readiness SLO.

Break glass requires explicit reason, bounded scope, short expiry, strong
authentication, alerting, independent review where configured, and complete
safe audit. It cannot bypass the local Ravi permission ceiling.
