---
id: console/pages/cli-read
title: "Ravi Pages CLI Read"
kind: feature
domain: console
capability: pages
feature: cli-read
tags:
  - ravi-pages
  - cli
  - agents
  - read
owners:
  - ravi-console
status: draft
normative: true
---

# Ravi Pages CLI Read

## Intent

An agent that receives a Ravi Page link MUST be able to read the Page's
content through the CLI instead of a browser. Private Pages (the `ship`
default) bounce a browser to Console login, so without this contract an agent
cannot read the Pages its own operator published.

`ravi pages read <url>` returns one published route as Markdown with its
title, links and the host's other routes. The agent picks what it needs: the
Markdown extraction to read, the entry file's source to see the markup, or
every published file of the route (to download or zip) to see or copy the
design. Reading is static: the files as published, never executed.

## Contract

```text
POST /api/cli/pages/read
```

Body (bounded JSON, at most 16 KB):

- `url` (required): an absolute `http(s)` URL on a Ravi Pages host
  (`*.ravi.page` or a bound custom domain). Credentials in the URL are
  rejected.
- `publicOnly` (default `false`): when true, only routes whose effective
  visibility is `public` may be read. The OSS client sets it for every turn
  that is not the operator's own (see Boundary).
- `format`: `markdown` (default, text extracted from the entry file), `html`
  (the entry file's source as published) or `files` (every file of the route's
  artifact version, with short-lived download URLs).
- `cursor` (default `0`) and `maxChars` (1000 to 256000, default 256000):
  character window over the formatted content.

Scopes: `console.projects.read` and `artifacts.read`. No new scope, so
existing `ravi login` sessions keep working.

Success returns `page` (url, host, path, title, description, effective
visibility, site, project, route, release, artifact version, file path, content
type, size, sha256), `content` (`format`, `representation`, `note`, `text`,
`cursor`, `nextCursor`, `totalChars`, `truncated`), for `files` also `files`
and `filesExpireAt`, `links` (absolute, at most 200), `routes` (the
active release's routes the caller may read, at most 200), `signals`
(`scripts`, `raviElements`, `staticTextChars`, `renderSuggested`) and
`contentTrust: "untrusted"`.

## Resolution And Access

Console MUST resolve the URL with the same resolver the Pages Worker uses
(`resolvePagesRoute`): host to site (custom domains included, one redirect
followed), active release, route match, SPA fallback and file lookup.

Access MUST follow the browser viewer rule for the CLI session's user:

- `public` routes are always readable;
- `private`, `protected_link` and `password` routes are readable only when
  `publicOnly` is false, the site belongs to the CLI session's organization
  and the user can read the site's project (`canAccessProject(..., "read")`);
- a project reader passes password routes, as the operator does in a browser.

Denials return `PAGE_ACCESS_DENIED` (403) with `details.reason` in
`public_only | org_forbidden | project_forbidden | password_route`. Unknown
hosts, missing routes and non-ready artifacts return `NOT_FOUND` (404).

The listed `routes` MUST NOT include non-public routes unless the caller passed
the member check, so a public-only read never reveals private route paths.

## Content

- Only the route's resolved file is read, from the Pages object store
  (`readObjectText`), at most 2 MB. Files outside `.html`, `.htm`, `.md`,
  `.markdown`, `.txt` return `PAGE_CONTENT_UNSUPPORTED` (415); larger files
  return `PAGE_CONTENT_UNSUPPORTED` (413).
- HTML is parsed with a real parser (htmlparser2). Scripts, styles,
  `noscript`, `template`, `svg`, frames, media, `head`, and elements hidden by
  the `hidden` attribute, `aria-hidden="true"` or inline `display:none` /
  `visibility:hidden` are dropped. Headings, paragraphs, lists, tables, links
  (absolute), emphasis, code, quotes, image alt text, form fields (label only,
  never values, never password fields) and `ravi-*` elements are kept.
- Text returned as `extracted_markdown` MUST be NFKC-normalized, stripped of
  control and zero-width characters, and every line that starts like a Ravi
  envelope (`[System`, `[Trigger`, `[Replying to`, `[from:`, `[+<digits>`,
  full-width brackets included) MUST have its bracket escaped. `entry_source`
  stays byte for byte; the OSS client fences it as untrusted data.
- Link text is NFKC-normalized and then escaped once as a whole: every `\`, `[` and `]` in the
  rendered text (text, attributes, blocks, full-width forms), so no bracket in it closes the link;
  inside a code span the escapes show as written. A link nested inside another renders as plain text
  and still enters `links`. Known limit: a backtick in the link text is not escaped and can open a
  code span that runs past the link. A destination with spaces, parentheses or
  angle brackets is wrapped in `<...>` so Markdown keeps the whole URL.
- `signals.renderSuggested` is true when the static text has fewer than 200
  non-space characters and the file has scripts or `ravi-*` elements. A future
  rendered read (Browser Run through the Pages Worker) answers those Pages; it
  is out of this version.

## Representations

Every answer MUST say what its text is, so an agent never mistakes an
extraction for the page:

- `markdown`: `representation: "extracted_markdown"`. The `note` MUST say
  that styles, layout, scripts and images are not included and point to
  `html` and `files` for the design.
- `html`: `representation: "entry_source"`, the entry file byte for byte. The
  `note` MUST say that linked stylesheets, scripts and images are separate
  files.
- `files`: `representation: "file_list"`; `text` lists the paths. `files`
  holds every asset of the route's artifact version (`path`, `contentType`,
  `sizeBytes`, `sha256`, `entrypoint`, `url`), at most 1000 files and 100 MB
  (else 413). Each `url` is a presigned GET on the Pages object store valid for
  300 seconds, signed only for a final key of that artifact version
  (`isFinalObjectKeyForArtifact`); any other stored key fails with 503. The
  entry file may be any type in this format. Access is the same rule as the
  other formats.

## Boundary

- Console owns resolution, authorization, extraction and neutralization.
- The OSS client owns only transport and turn classification: it MUST send
  `publicOnly: true` whenever the current turn is not the operator's own
  (terminal, the operator's linked direct chat, or a routine the operator owns),
  using the same classifier as connector calls. Console cannot see the turn, so
  this is a client duty, like `X-Ravi-Exec-Context`.
- The OSS client SHOULD call this endpoint only for Pages hosts and MUST fence
  the returned text as untrusted data. It downloads `files` itself (to a
  directory or a zip) and MUST NOT print the presigned URLs.

## Audit

Every member read of a non-public route writes `pages.cli_read.allowed`; every
member-check denial writes `pages.cli_read.denied` with the reason. Public
reads are not audited.
