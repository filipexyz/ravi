---
id: console/auth
title: "Console Auth"
kind: capability
domain: console
capability: auth
capabilities:
  - local-ravi-link
tags:
  - auth
  - workos
  - organizations
  - cli
owners:
  - ravi-console
status: draft
normative: true
---

# Console Auth

## Provider

Ravi Console SHOULD use WorkOS AuthKit as the default authentication provider.

WorkOS SHOULD be used for:

- hosted sign-in and sign-up;
- social login;
- email/password or magic auth;
- organizations;
- organization memberships;
- role-based access control;
- SSO readiness;
- Directory Sync readiness;
- future enterprise onboarding.

Detailed WorkOS boundaries live in `console/workos`.

Auth MUST be kept separate from provider connections. A user signing in with GitHub, Google, Microsoft, or another social provider MUST NOT automatically authorize Ravi automations to operate that provider.

## Provider Boundary

The application MUST NOT use WorkOS user IDs or organization IDs as primary business IDs.

The application MUST store provider mappings separately:

- `auth_identities`
- `auth_organization_links`
- `auth_membership_links`
- `platform_operators` for global Console management. Only a platform module
  writes it (see `core/platform-operators` in `console/modules`); this tree
  ships none, so the table stays empty and nobody is an operator, whatever the
  identity provider sends.

Internal code MUST use Ravi-owned IDs:

- `user_id`
- `organization_id`
- `membership_id`
- `project_id`

## Anonymous Development Mode

Ravi Console MAY support anonymous local development mode through `RAVI_CONSOLE_ANONYMOUS_MODE=true`.

Anonymous mode MUST be explicit. It MUST NOT be enabled by default.

Anonymous mode MUST NOT pretend to be WorkOS. It is a separate local development auth mode with an internal anonymous actor.

Anonymous mode MUST NOT be used for production Console or Ravi Pages traffic.

When neither WorkOS nor anonymous mode is configured, protected Console routes MUST NOT open. They SHOULD redirect to the login/setup screen.

## Core Tables

The auth domain SHOULD support:

```text
users
  id
  primary_email
  display_name
  avatar_url
  status
  created_at
  updated_at

organizations
  id
  slug
  name
  status
  created_at
  updated_at

organization_memberships
  id
  organization_id
  user_id
  role
  status
  created_at
  updated_at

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

## Roles

Initial organization roles SHOULD be:

- `owner`: full organization, billing, members, projects, destructive actions.
- `admin`: manage members, projects, Pages publishes, tokens, settings.
- `developer`: publish artifacts, manage artifacts, read logs.
- `viewer`: read-only project and artifact visibility.
- `billing`: billing and invoice access without publish permissions.

Project-specific permissions MAY further narrow access.

WorkOS AuthKit default organization memberships use the role slug `member`.
Console MUST map that slug to `viewer` (least privilege, same default as
browser session `normalizeConsoleRole` for unrecognized WorkOS roles). WorkOS
`admin` already matches Console `admin`. Console MUST accept common claim
shapes (`role` string, `roles[]`, `{ slug }`, `organization_role`) without
elevating privilege. Unknown slugs MUST stay fail-closed on CLI org-scoped
tokens unless an existing Ravi membership can authorize the user.

## Sessions

- Server routes MUST validate authenticated sessions.
- Organization context MUST be explicit for every organization-scoped route.
- If the user belongs to multiple organizations, the active organization MUST be selected or derived from the URL.
- Session claims MAY cache role and permission summaries, but server-side authorization MUST remain authoritative.

## Claiming An Account Created For An Email

Members added by email, invites and shared Pages can create a user row for an
email before that person ever signs in. When a WorkOS sign-in has no matching
`auth_identities` row but its email matches an existing user, Console MUST link
the sign-in to that user only when WorkOS reports the email as verified
(`emailVerified: true`). Otherwise it MUST refuse with
`email_verification_required` and show a "Verify your email" screen, because
taking over the row would hand its access to whoever typed the address.

## No Organization Onboarding

When a signed-in user has no active Ravi organization membership and the WorkOS
session has no organization context, Console MUST treat organization creation as
the first onboarding step.

The no-organization state MUST instruct the user to create an organization before
opening projects, billing, or audit logs. Accepting an existing invitation MAY be
shown as a secondary recovery path, but it MUST NOT be the primary instruction.
When Pages were shared with the user (`console/access`), the no-organization
state lists them first as "Shared with you", with creating an organization as
the secondary action.

Console MUST route organization creation through the hosted AuthKit setup flow
until Ravi owns a first-party organization creation surface with equivalent
provider mapping, auditing, billing bootstrap, and membership creation.

After AuthKit returns with an organization context, Console MUST sync the
WorkOS organization into Ravi-owned `organizations`, `organization_memberships`,
and auth mapping records before product surfaces open.

## Local Ravi Link

Local `ravi` CLIs MUST authenticate through a first-party CLI flow, not by
copying browser cookies.

WorkOS MAY prove the human identity during `ravi login`, but Console MUST
exchange that proof into Ravi-owned CLI credentials before any artifact publish
or project mutation.

Detailed rules live in `console/auth/local-ravi-link`.

## API Keys and Agent Access

Human auth and machine auth MUST be separate.

The Console SHOULD support:

- user sessions for browser access;
- project API keys for publish automation;
- agent tokens for Ravi agents;
- service tokens for internal workers.

Machine credentials MUST be scoped by organization, project, resource, and allowed actions.

## Provider Connections

External provider grants MUST live under `console/provider-connections`.

Auth mapping tables MUST identify who the user is and which Ravi organization they belong to. They MUST NOT be used as the only record of access to external services.

If an auth provider returns upstream OAuth tokens, product code MUST hand them to the provider connection layer and store only vault references plus safe token metadata.

Agents and automations MUST use provider capabilities through Ravi services, not human session tokens.

## Acceptance Criteria

- A user can sign in and resolve to an internal `user`.
- A WorkOS organization can resolve to an internal `organization`.
- A membership can be checked without leaking provider details into product code.
- Enterprise SSO and Directory Sync can be added without a domain model rewrite.
- Social login can be enabled without accidentally granting provider automation access.
- A signed-in user with no organization is instructed to create an organization
  first, then Console opens only after the organization context syncs into Ravi
  records.
