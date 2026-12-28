# Ravi Pages CLI Read Checks

- `POST /api/cli/pages/read` requires `console.projects.read` and
  `artifacts.read` and a bounded JSON body.
- A public route is readable by any CLI session and is not audited.
- A private route is readable by a project reader of the same organization and
  writes `pages.cli_read.allowed`.
- `publicOnly: true` refuses a private route with reason `public_only` and
  lists only public routes.
- Another organization's private route is refused with `org_forbidden`; a
  member without project read is refused with `project_forbidden`; both write
  `pages.cli_read.denied`.
- Unknown hosts answer `NOT_FOUND`; non-http URLs answer `PAYLOAD_INVALID`.
- Hidden elements, scripts and styles never reach `content.text`; password
  fields and field values never appear.
- Envelope-like line starts are escaped, including full-width brackets.
- A bracket, a trailing backslash, a full-width bracket or backslash, block content and an attribute
  value inside a link never close it; a nested link renders as plain text and enters `links`; nested
  links render in linear time (`read-extract-escape.test.ts`).
- `cursor`/`maxChars` page through long content and `nextCursor` is null on the
  last window.
- Non-text files answer `PAGE_CONTENT_UNSUPPORTED`.
- A script-driven data page reports `renderSuggested: true`.
- `markdown` answers `representation: "extracted_markdown"` with a note that
  styles, layout, scripts and images are not included; `html` answers
  `entry_source` with the file byte for byte.
- `files` lists every file of the route's artifact version with a presigned GET
  valid for 300 seconds, marks the entry file, and audits `fileCount` on member
  reads; it works for a non-text entry file.
- `files` never signs a stored key outside the route's artifact version.
