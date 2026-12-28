---
id: console/slugs
title: "Console Slugs"
kind: capability
domain: console
capability: slugs
tags:
  - slugs
  - routing
owners:
  - ravi-console
status: draft
normative: true
---

# Console Slugs

## Intent

Slugs are user-facing stable identifiers used by Ravi Console for organization, project, artifact, route, URL, and future hosting namespaces.

Slug validation MUST protect platform routes, reserved product namespaces, security-sensitive names, common infrastructure names, and future `ravi.page` routing assumptions.

## Scope

This policy applies to any Console-owned field named `slug` unless a narrower spec explicitly overrides it.

Known consumers include:

- organization slugs;
- project slugs;
- artifact slugs;
- future Pages route aliases;
- future hosted subdomain labels;
- future team/workspace URL segments.

Provider IDs, UUIDs, hostnames, API key prefixes, and external URLs are not slugs.

## Shape

A Console slug MUST:

- be lowercase ASCII;
- contain only `a-z`, `0-9`, and `-`;
- start with a letter or number;
- end with a letter or number;
- collapse repeated separators before validation when auto-generated from a name;
- be at least 2 characters long;
- be at most 63 characters long when it may become a DNS label;
- be at most 80 characters long for non-DNS internal URL segments.

A Console slug MUST NOT:

- contain uppercase letters;
- contain whitespace;
- contain `_`, `.`, `/`, `:`, `@`, `+`, `%`, `?`, `#`, `&`, `=`, or unicode homoglyphs;
- start or end with `-`;
- contain `--`;
- look like a UUID;
- look like a raw provider id;
- look like an IPv4 address;
- be only digits.

When a slug can become a DNS label, it MUST satisfy the stricter 63-character DNS-safe limit.

## Normalization

Name-to-slug suggestion SHOULD:

- trim leading/trailing whitespace;
- lowercase;
- remove diacritics when possible;
- replace runs of unsupported characters with `-`;
- collapse repeated `-`;
- trim leading/trailing `-`.

Normalization is only a suggestion mechanism. The server MUST validate the final slug and MUST reject invalid slugs instead of silently changing them.

## Reserved Exact Slugs

The following slugs MUST be reserved globally across Console-owned slug namespaces:

- `account`
- `accounts`
- `admin`
- `api`
- `app`
- `apps`
- `asset`
- `assets`
- `auth`
- `billing`
- `blog`
- `callback`
- `cdn`
- `cloud`
- `console`
- `dashboard`
- `dev`
- `docs`
- `domain`
- `domains`
- `edge`
- `enterprise`
- `error`
- `events`
- `help`
- `home`
- `internal`
- `invite`
- `login`
- `logout`
- `me`
- `new`
- `oauth`
- `org`
- `organization`
- `organizations`
- `preview`
- `pricing`
- `privacy`
- `project`
- `projects`
- `public`
- `ravi`
- `ravi-bot`
- `ravi-cloud`
- `ravi-console`
- `ravi-page`
- `ravi-pages`
- `root`
- `settings`
- `signin`
- `sign-in`
- `signup`
- `sign-up`
- `static`
- `status`
- `support`
- `sys`
- `system`
- `team`
- `teams`
- `terms`
- `token`
- `tokens`
- `user`
- `users`
- `webhook`
- `webhooks`
- `www`

## Reserved Prefixes

The following prefixes MUST be rejected unless a narrower internal-only spec explicitly allows them:

- `admin-`
- `api-`
- `auth-`
- `billing-`
- `console-`
- `internal-`
- `ravi-`
- `root-`
- `sys-`
- `system-`
- `www-`

The following generated-id prefixes MUST be rejected for user-created slugs to avoid confusion with internal identifiers:

- `art-`
- `artv-`
- `artva-`
- `dep-`
- `env-`
- `org-`
- `proj-`
- `usr-`

## Reserved Suffixes

The following suffixes SHOULD be rejected for public routing slugs:

- `-admin`
- `-api`
- `-auth`
- `-billing`
- `-cdn`
- `-internal`
- `-root`
- `-system`
- `-www`

## Security-Sensitive Names

Slugs MUST NOT equal common sensitive filenames, protocol discovery names, or infrastructure hostnames, including:

- `acme-challenge`
- `autoconfig`
- `autodiscover`
- `config`
- `dns`
- `ftp`
- `imap`
- `mail`
- `mx`
- `ns`
- `pop`
- `smtp`
- `ssh`
- `ssl`
- `tls`
- `well-known`

If a slug maps to a path, `.well-known` and any leading-dot segment MUST be blocked separately at the router layer.

## Namespace Uniqueness

Slug uniqueness MUST be enforced server-side at the correct namespace boundary:

- organization slug: globally unique;
- project slug: unique within organization;
- artifact slug: unique within project;
- Pages hosted slug: globally unique in the hosted subdomain namespace and
  derived from `<organizationSlug>-<projectSlug>` for project-owned Pages;
- Pages route alias: unique within its site or project, depending on routing design;
- hosted subdomain label: unique in the hosted domain namespace.

Client-side checks MAY exist, but database constraints or transactional server checks MUST be authoritative.

## Public Error Contract

Public slug validation errors MUST be intentionally coarse.

The API MUST NOT reveal whether a slug failed because it was:

- already taken;
- globally reserved;
- internally reserved by prefix or suffix;
- security-sensitive;
- DNS-unsafe;
- invalid by shape;
- blocked by an abuse or risk rule.

Any rejected slug MUST return the same public field-level error:

```json
{
  "error": "slug_unavailable",
  "fieldErrors": {
    "slug": "This slug is unavailable."
  }
}
```

The public HTTP status SHOULD be:

- `400` when the request body is malformed or required non-slug fields are invalid;
- `409` when the request is otherwise valid but the slug cannot be used.

For user-facing copy, "unavailable" MUST be used instead of "reserved", "taken", "invalid", "blocked", or "security-sensitive".

Client-side validation MAY show generic format guidance before submit, but once the server rejects a slug, the user-facing reason MUST collapse to `slug_unavailable`.

## Internal Rejection Reasons

The server MAY classify slug rejection internally using stable reason codes.

Suggested internal reason codes:

- `missing`
- `invalid_characters`
- `invalid_length`
- `reserved_exact`
- `reserved_prefix`
- `reserved_suffix`
- `security_sensitive`
- `dns_unsafe`
- `uuid_like`
- `provider_id_like`
- `ipv4_like`
- `numeric_only`
- `namespace_conflict`
- `risk_rule`

Internal reason codes MUST NOT be returned to the client.

## Audit Events

Every server-side slug rejection MUST create an internal audit event or equivalent append-only event.

The event SHOULD use:

- `action = "slug.rejected"`;
- `target_type = "slug"`;
- active `organization_id` when available;
- `project_id` only when the rejected slug is scoped to an existing project;
- actor type and actor id;
- metadata with namespace, attempted normalized slug, internal reason code, source, and request id when available.

The event MAY include the raw attempted slug only if it is already normalized and safe to store. If raw input contains unsupported characters, unicode, control characters, or suspicious payload-like content, the event SHOULD store a hash/redacted value instead of the raw string.

Slug audit metadata MUST NOT include:

- WorkOS access tokens;
- provider session payloads;
- API key material;
- secrets;
- request cookies.

Successful slug-backed resource creation MUST also be audited by the resource-specific event, such as `project.created`.

## Product Behavior

The UI SHOULD explain rejected slugs as unavailable, not as internal platform details.

The UI MAY suggest alternatives such as:

- appending a short organization suffix;
- appending a year;
- appending a purpose word.

The UI MUST NOT automatically mutate a submitted slug after a server conflict. The user or agent must explicitly submit the replacement.

## Agent Behavior

Agents creating projects or artifacts MUST:

- generate slugs through the same normalization rules;
- avoid reserved exact slugs, prefixes, and suffixes;
- retry only with explicit alternate slugs when the API returns `slug_unavailable`;
- never infer availability from local state alone.

## Acceptance Criteria

- Invalid slugs fail before persistence.
- Reserved slugs fail before persistence.
- Duplicate slugs fail with `slug_unavailable`.
- Public API responses never distinguish reserved, invalid, sensitive, or conflicting slug failures.
- Internal audit/events preserve the rejection reason for operators.
- Project creation, artifact creation, and future hosted route creation use the same slug policy.
- No user-created slug can shadow Console routes, auth routes, API routes, product namespaces, internal ids, or common infrastructure names.
