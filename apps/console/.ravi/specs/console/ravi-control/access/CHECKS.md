---
id: console/ravi-control/access
mode: checks
---

# Ravi Control Access Checks

- Admin, Operator, Member, Observer, and Auditor default bundles are explicit
  and separately tested.
- Organization admin status does not become unrestricted local authority.
- Organization, installation, project, agent, chat, capability, channel, and
  risk scopes narrow correctly.
- View, chat, operate, manage, approve, audit, and administer are independently
  authorized.
- Every decision records binding, resource, action, risk, policy version,
  compiled capabilities, approval rule, and safe reason.
- Grants are signed, short-lived, operation-bound, audience/scope/nonce
  protected, and rejected on replay, expiry, stale policy, or mismatch.
- Local Ravi denial remains terminal even after Console approval.
- Approval enforces eligible reviewer, current authority, separation of duties,
  exact input/resource binding, policy version, and expiry.
- Membership/binding/installation/controller revocation blocks new work and
  closes affected control within the readiness SLO.
- Break-glass is explicit, scoped, time-bound, alerted, reviewed, audited, and
  still bounded by local Ravi authority.
- Permission explain is useful without leaking hidden resources, secret data,
  tokens, or private local policy.
