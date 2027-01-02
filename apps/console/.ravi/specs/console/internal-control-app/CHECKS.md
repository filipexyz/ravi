# Console Internal Control App Checks

- No OSS Ravi App manifest, OSS skill, or OSS spec ships internal Console backoffice controls.
- `POST /api/internal/admin/entitlements/grant` requires `RAVI_ADMIN_TOKEN`, only grants the explicit `console.internal_control` or `console.managed_runtime` bootstrap features, rejects every other key (including `console.bugs_ops`), and writes audit transactionally.
- `POST /api/internal/admin/organizations/create` requires `RAVI_ADMIN_TOKEN`, validates slug policy, is idempotent by slug, creates billing, upserts owner membership, and writes audit transactionally.
- `POST /api/internal/admin/organizations/delete` requires `RAVI_ADMIN_TOKEN`, only hard-deletes empty admin-created orgs, rejects resource-owning orgs, and writes audit transactionally.
- `POST /api/internal/admin/organizations/members/upsert` requires `RAVI_ADMIN_TOKEN`, is idempotent by org/user, supports only known roles, can create an audited email user stub when explicitly requested, activates membership, refuses unsafe last-owner demotion, and writes audit transactionally.
- `POST /api/internal/admin/organizations/members/remove` requires `RAVI_ADMIN_TOKEN`, marks membership `removed`, is idempotent when already removed, refuses removing the last active owner, and writes audit transactionally.
- `POST /api/internal/admin/projects/move` requires `RAVI_ADMIN_TOKEN`, rejects target slug conflicts and unsupported resource blockers, moves project-owned denormalized organization rows transactionally, preserves historical audit rows, and writes source/target transfer audit.
- `POST /api/internal/admin/managed-runtime/controllers/rotate` requires `RAVI_ADMIN_TOKEN`, accepts only one explicit instance plus idempotency key and reason, queues the canonical `rotate_controller` operation, rejects deleted or project-unbound instances, and writes same-transaction audit without handling controller secrets.
- `POST /api/internal/admin/pages/sites/create` requires `RAVI_ADMIN_TOKEN`, validates the hosted slug, resolves one active target project or rejects ambiguity, refuses global slug conflicts, and writes audit transactionally.
- `GET /api/cli/internal/control/summary`, org/user read endpoints, and feature endpoints require CLI auth, `console.control.read`, and enabled `console.internal_control`.
- Org/user read endpoints return sanitized records without raw WorkOS/OAuth/provider payloads.
- Initial `orgs/:orgRef/features` rejects cross-organization lookup instead of leaking tenant existence.
- Console mutating endpoints require internal operator capability and target-specific capability.
- Console CLI credentials do not imply operator capability.
- Access-request approval writes audit before or in the same transaction as membership/invite mutation.
- Access-request approval is idempotent for request, target organization, target user, and role.
- Pages diagnostics return sanitized provider state and do not expose tokens, raw provider payloads, or private content.
- Cross-tenant misses are coarsened unless the caller has explicit internal diagnostic permission.
