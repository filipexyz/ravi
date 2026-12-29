---
id: console/workos
title: "Console WorkOS Boundary"
kind: capability
domain: console
capability: workos
tags:
  - workos
  - auth
  - provider-boundary
  - mcp
owners:
  - ravi-console
status: draft
normative: true
---

# Console WorkOS Boundary

## Intent

WorkOS is the default identity and authorization platform for Ravi Console.

WorkOS SHOULD reduce the amount of auth infrastructure Ravi owns, but it MUST NOT become the source of truth for Ravi product identity, provider access grants, automations, billing, projects, artifacts, or Pages publishes.

## Separate Concerns

The Console MUST keep these concerns separate:

- authentication: proving which human user is signed in;
- organization access: deciding which Ravi organization the user may operate;
- external provider connection: granting Ravi access to a third-party account such as GitHub, Slack, Google, Microsoft, or another provider;
- Ravi API authorization: letting first-party or third-party clients call Ravi APIs, MCP servers, or CLIs;
- automation execution: running Ravi-owned workflows against Ravi resources and connected providers.

WorkOS MAY participate in more than one of these flows, but product code MUST model them as separate domains.

## AuthKit

AuthKit SHOULD be used for:

- hosted sign-in and sign-up;
- user sessions;
- social login;
- organization membership bootstrap;
- enterprise SSO readiness;
- Directory Sync readiness;
- MFA/passkey readiness;
- RBAC claims that can speed up UI decisions.

AuthKit sessions MUST resolve into Ravi-owned records before product code runs:

- `users`;
- `organizations`;
- `organization_memberships`;
- `auth_identities`;
- `auth_organization_links`;
- `auth_membership_links`;
- `platform_operators` when the WorkOS user is a global platform operator.

Product services MUST authorize against Ravi-owned records and permissions, not raw WorkOS IDs.

## Platform operators

Global Console management (`/manage`) is not an organization entitlement.

v0 source of truth is WorkOS **user metadata** key `ravi_platform_operator`
(`true` / `"true"`). AuthKit session `user` objects come from User
Authentication responses, which omit `metadata`. On each identity sync into
Ravi `users`, Console MUST read that key from WorkOS User Management
`GET /user_management/users/:id` (server-side `WORKOS_API_KEY`) and then
upsert or clear `platform_operators` for that Ravi user. Assignment is done
in the WorkOS Dashboard or User Management API; no organization membership
is required.

Product authorization MUST use the Ravi `platform_operators` row, not the raw
WorkOS metadata object or session permission claims. AuthKit `permissions[]`
exist on the session but are organization-scoped and MUST NOT gate `/manage`.

Detailed rules live in `console/platform-operators` (not in this tree yet; arrives with the cloud modules port).

## Logout

Browser logout MUST end both the local Console session and the WorkOS/AuthKit
session.

The Console MUST redirect the browser through the WorkOS logout endpoint using
the active WorkOS session ID. Deleting local cookies alone is not sufficient.

The WorkOS logout `return_to` URL SHOULD land on the normal Console login entry.
If WorkOS has ended the session, that login entry MAY immediately start the
normal AuthKit sign-in flow.

The configured WorkOS Sign-out redirect allowlist MUST include the production
logout return URL used by the Console.

Console logout controls MUST use full browser navigation to `/logout`. They MUST
NOT link directly to `/login`, because that skips WorkOS session revocation.

## Social Login

Social login is an authentication mechanism, not a durable provider connection by itself.

Using GitHub, Google, Microsoft, Apple, or another provider to sign in MUST NOT automatically grant Ravi permission to operate that provider on behalf of the user.

If a social login flow returns provider metadata or provider tokens, the Console MUST treat them as authentication bootstrap data until an explicit provider connection is created.

## Provider Tokens From Auth Flows

If WorkOS is configured to return upstream provider tokens, those tokens MUST be handled through the provider connection system.

The Console MUST NOT:

- expose upstream provider tokens to browser code;
- store upstream provider tokens directly in ordinary relational columns;
- write tokens to audit events, logs, `.ravi/` files, or job payloads;
- let agents receive raw tokens;
- treat a WorkOS browser session token as a provider API token.

The Console MUST:

- store only encrypted vault references or secret-manager handles in product tables;
- bind tokens to a `provider_connection`;
- record scopes, resource grants, issuer, expiry, refresh capability, and revocation state;
- verify that the connected provider account is intentionally linked to the active Ravi organization or project.

## WorkOS Connect

WorkOS Connect SHOULD be considered for authorizing external clients to access Ravi APIs, Ravi CLIs, and Ravi MCP servers.

Connect is not the same thing as connecting a user's external SaaS providers to Ravi.

Connect-issued tokens MUST be verified by Ravi services before access. Their claims MAY identify a user and organization, but Ravi services MUST still enforce Ravi-owned permissions.

For first-party Ravi clients, Connect MAY be used with trusted first-party applications.

For customer or partner applications, Connect MAY be used with third-party OAuth or M2M applications when Ravi wants those applications to call Ravi APIs.

## Organization Role Claims

WorkOS AuthKit access tokens commonly include:

- `org_id` and optionally `organization_id`;
- `role` as a string slug, most often the WorkOS default `member`;
- `roles` as a string array;
- occasionally a nested object such as `{ "slug": "member" }` or
  `organization_role`.

Console MUST treat these claims as identity bootstrap, not as the durable
authorization store. After the human is identified, CLI and browser product
authorization MUST use Ravi-owned `organization_memberships`.

When a WorkOS role slug must be copied into a new Ravi membership, Console
MUST map:

- exact Console slugs `owner|admin|developer|viewer|billing` to themselves;
- WorkOS default `member` to Console `viewer`.

`member` maps to `viewer` because browser session sync already defaults
unrecognized WorkOS roles to `viewer`, and because `viewer` is the least
privilege Console role. It MUST NOT map to `developer`, `admin`, or `owner`.
Publish still requires `owner`, `admin`, or `developer` (or a matching
project membership). Existing Ravi membership roles MUST NOT be overwritten
by a later WorkOS claim.

Unknown slugs MUST fail closed for first-time org-scoped CLI exchange. Logs
MUST record claim shape, source claim, slug(s), parser path, organization id
suffix, and whether a user-only fallback was possible. Logs MUST NOT include
raw access tokens or full email addresses.

The user-facing CLI error MUST keep code `ORG_ACCESS_DENIED` and MUST say
which claim was missing or invalid, which Console roles are accepted, and
the next step (`ravi login` via `/cli/authorize?user_code=…`, ask an org
owner to assign a Console-compatible role, or retry incognito if SSO used
the wrong account).

## WorkOS CLI Auth

WorkOS CLI Auth / OAuth device authorization SHOULD be the default human login
bootstrap for local `ravi login`.

CLI auth MUST use a public client flow. The local CLI MUST NOT contain a WorkOS
client secret.

After WorkOS validates the human, Ravi Console MUST exchange the validated
identity into Ravi-owned CLI credentials. CLI publish authorization MUST be
enforced by Ravi-owned users, organizations, memberships, projects, local
installations, scopes, and policy.

Detailed local CLI linking rules live in `console/auth/local-ravi-link`.

## MCP Authorization

If Ravi exposes MCP servers through the Console, WorkOS MAY be used as the OAuth authorization server for those MCP servers.

Ravi MCP servers MUST:

- publish protected-resource metadata when required by MCP clients;
- verify WorkOS-issued access tokens server-side;
- check Ravi-owned organization, project, resource, and capability permissions after token verification;
- emit audit events for MCP tool calls that mutate state or read sensitive resources.

MCP authorization MUST NOT bypass the provider connection model. MCP tools that call GitHub, Slack, Google, or other providers MUST use Ravi provider connections and capability checks.

## WorkOS Actions

WorkOS Actions MAY be used to make auth-time decisions, such as registration allow/deny, organization policy checks, or additional audit capture.

Actions MUST NOT become the general automation runtime.

Action endpoints MUST validate WorkOS signatures before processing requests.

Action failures MUST be designed explicitly as fail-open or fail-closed per auth flow. The default for security-sensitive onboarding SHOULD be fail-closed.

## Data Model

The WorkOS integration SHOULD use these mapping tables:

```text
auth_identities
  id
  provider
  provider_user_id
  user_id
  email
  raw_profile_json
  created_at
  updated_at

auth_organization_links
  id
  provider
  provider_organization_id
  organization_id
  created_at
  updated_at

auth_membership_links
  id
  provider
  provider_membership_id
  membership_id
  created_at
  updated_at

platform_operators
  user_id
  source
  created_at
  updated_at
```

Provider access grants MUST live outside these auth mapping tables, under `provider_connections` and related tables.

## Audit

The Console MUST audit:

- WorkOS user mapped to Ravi user;
- WorkOS organization mapped to Ravi organization;
- WorkOS membership mapped to Ravi membership;
- login provider used when safe to store;
- session-sensitive permission denials;
- auth action allow/deny decisions;
- Connect client authorization when Ravi APIs or MCP servers are used.

Audit events MUST NOT include WorkOS API keys, session cookies, provider access tokens, refresh tokens, or raw signed JWTs.

## External References

Implementation should check current WorkOS docs before coding provider-specific behavior:

- AuthKit Social Login: `https://workos.com/docs/authkit/social-login`
- WorkOS GitHub OAuth: `https://workos.com/docs/integrations/github-oauth`
- WorkOS Connect OAuth Applications: `https://workos.com/docs/authkit/connect/oauth`
- WorkOS MCP authorization: `https://workos.com/docs/authkit/mcp`
- WorkOS Actions: `https://workos.com/docs/authkit/actions`

## Acceptance Criteria

- A GitHub social login signs a user in without implicitly granting repository automation access.
- A WorkOS user can be mapped to a Ravi user without leaking WorkOS IDs through product services.
- An org-scoped WorkOS CLI token whose role is the default `member` slug, a
  nested `{ slug }`, or a `roles[]` array can be mapped without privilege
  elevation, or denied with an actionable `ORG_ACCESS_DENIED`.
- A future MCP client can authenticate with WorkOS while still being authorized by Ravi permissions.
- A future provider automation can use a provider connection even if the user originally signed in with a different provider.
