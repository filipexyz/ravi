---
id: console/pages/password-access
mode: why
---

# Why Password Access Is Separate

Ravi Pages already has immutable content releases and Ravi-identity access.
Shared-password access has a different lifecycle: visitors are anonymous, the
credential must rotate independently, and old content rollback must never
restore old credentials.

Keeping policy and password sessions server-visible lets Console revoke access,
audit decisions, and keep verifiers out of the edge manifest. Keeping the
Worker as the byte-serving boundary ensures a failed password check never reads
or returns protected R2 content.
