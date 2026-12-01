# Read a Ravi Page from the CLI / CHECKS

- `readPage` POSTs `/api/cli/pages/read` with the normalized URL, `publicOnly`
  and `format`, and returns the normalized page.
- A non-`*.ravi.page` host without `--custom-domain` fails before any Console
  call.
- A turn with a runtime context the classifier refuses reads with
  `publicOnly: true`; the terminal reads with `publicOnly: false`.
- The linked owner's own message reads with `publicOnly: false` in any
  session, the agent's shared session (`agent:<id>:main`) included, and in a
  group, with no confirmation; an owner account not linked to the login
  reads as that contact (`person`), so Console decides with that account's own
  link; `pageReadTurnBlock` still explains `not_owner`.
- Another contact's message reads as that person in a direct chat and in a
  group (the contact who wrote, never the group), with `publicOnly: false` and
  `x-ravi-actor-contact` set to that contact on `POST /api/cli/pages/read`; an
  unresolved speaker and an agent relay read public-only.
- A refused `person` read names the case in `details.turn` (`not_member`,
  `no_page_access`), and the gateway relay keeps it; `ACTOR_NOT_LINKED` is
  not remapped (its own refusal carries `linkFlow`); the operator's own
  refusal keeps the `ravi login` wording.
- A 403 with reason `public_only` maps to `PAGE_ACCESS_DENIED` exit 3; other
  reasons exit 1; 404 maps to `PAGE_NOT_FOUND`; 413/415 to
  `PAGE_CONTENT_UNSUPPORTED`.
- `fencePageText` wraps text between two markers with the same nonce.
- The guard denies `WebFetch` and `*navigate*` tools with a `*.ravi.page` URL
  and `curl https://x.ravi.page/...`, and allows `ravi pages read ...`, plain
  `echo`, other hosts and non-fetch tools.
- "Ravi Page Links" mounts for full access and for the `pages` group, not for
  unrelated groups, no capabilities, or sentinels.
- Markdown answers carry `representation: "extracted_markdown"` and a note
  that styles and layout are missing.
- `--format zip --out x.zip` asks Console for `files`, writes a zip that
  standard tools open, and the result never contains the signed URLs.
- `--format files|zip` without `--out`, and `--out` with a text format, are
  usage errors before any Console call.
- A tampered file (sha256 mismatch), an unsafe path, a non-empty target
  directory and an existing zip file are refused.
- `bun test src/pages/read.test.ts src/pages/read-download.test.ts` verifies a
  restricted writer cannot plant provider settings through a manifest; denial
  happens before file fetches or partial writes, even if a safe file comes first.
- Nested settings, case variants and output symlinks retain the settings guard.
  Ordinary assets and filenames containing trailing spaces retain their bytes
  and names. An already host-authorized writer can write settings.
- A ZIP may contain settings as inert members, but its own destination cannot
  overwrite provider settings without the required host authority.
- `bun test src/runtime/delegated-requester.test.ts` ("Page reads in a thread the person asked for"): a thread the owner asked into reads a private Page as the owner's contact, a member's thread as that member, and a thread no person asked into stays public-only.
