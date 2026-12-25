# Why

Email contains high-trust communication. If Ravi agents can receive mail for
many customers and projects, cross-tenant leakage is the highest-severity class
of bug.

Isolation must be enforced in schema, service, policy, runtime context, and
tooling. Prompt instructions alone are not isolation.

Grant-based access gives us a way to let a generic agent operate one mailbox
without granting it every other mailbox in the organization.
