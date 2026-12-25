---
id: console/widgets
title: "Widgets and org themes checks"
kind: checks
domain: console
capability: widgets
owners:
  - ravi-console
status: draft
normative: true
---

# Checks

## Theme

- An unknown token path, key or `$type`, an unsafe value (`url(`, `@`, `;`,
  `\`, `<`, `>`, stray braces, control characters), or an alias that is
  unknown, of another type, cyclic or deeper than 8 is an error with its line.
- Every token value in the CSS is rewritten from its parsed form; an omitted
  or failing token takes the default value.
- The CSS declares `@layer ravi.theme, ravi.pieces`, the light variables on
  `:root`, the dark ones under `prefers-color-scheme: dark` (unless
  `[data-theme="light"]`) and `[data-theme="dark"]`, and compact spacing
  under `[data-ravi-density="compact"]`.
- `color-scheme` is set only on `ravi-view`, `ravi-widget`, `ravi-form` and
  the runtime's dialogs (light, dark under the same conditions as the dark
  values), never on
  `:root`: a page with `background: #fff` and no text color stays readable in
  dark mode.
- Every contrast pair is checked in light and dark, including avatar
  initials on background tertiary and status text on background secondary;
  one failing pair is a `THEME_CONTRAST` error and the theme does not
  publish. Translucent colors are composited before measuring.
- `fields.json` accepts only the closed keys and displays; omitted keys keep
  the first display.
- The logo is at most 64 KiB with one `<svg>` root; scripts, handlers,
  foreign content and external references are removed with warnings; it is
  drawn only through `<img>`.
- The default theme compiles and passes every contrast pair in both modes.

## Widget

- `widget.json` rejects unknown keys, more than 40 fields, bad keys, the key
  `item`, a role incompatible with the type, and variants without `default`.
- `widget.html` rejects unknown elements, `/>`, forbidden attributes (`style`,
  `class`, `id`, `on*`, `aria-*`, `data-*`, `role`, `tabindex`), values
  outside a piece's list, interpolation inside a longer attribute, unknown
  fields and filters, filters on the wrong type, unclosed or misplaced blocks,
  and content outside variant blocks; each diagnostic has file, line and
  column.
- `{#each}` over anything but multi_select, person or ref fails.
- `update` without `set`, `set` on archive or open, `href` outside open and
  `confirm` on open fail; `set` values follow the type table and `@me` only
  on create.
- The accessibility lint refuses images without `alt`, avatars without
  `name`, buttons, links and colored badges without text every record has
  (an optional field or an `{#if}` without `{:else}` is not enough; a
  required field, a checked field or an `{#each}` item is), toned text without
  text, skipped explicit heading levels, and cards without a title (a warning
  in `compact`).
- `example.json` holds one record or at most 20; real-looking e-mails and
  phone numbers warn, reserved example domains do not.
- Rendering escapes every value, keeps only `http`, `https`, `mailto` and
  `tel` URLs, and adds `rel="noopener noreferrer"` to links and
  `referrerpolicy="no-referrer"` to images.
- Status and select render the option name; buttons are named
  "<label>: <title>" (an image's alt counts, an empty label falls back to the
  verb, never ": <title>"); an empty title reads "Sem título"; records carry
  `data-ravi-row`, fields `data-ravi-field` and `data-ravi-value`.
- Spaces inside `{#if}` and `{#each}` survive rendering; dates are
  `<time datetime>`; initials keep the full name for screen readers.
- Badges and the current status step keep the option colors; the tags paint
  their own background.
- A button the view does not allow is not rendered; a prerender renders
  allowed buttons disabled.

## Matching and tags

- Explicit map, then key, then normalized name or label, then the only
  unused column of the exact type; types follow the compatibility table.
- A required field without a column fails the ship with the candidate
  columns; an optional one warns and renders empty.
- Kit tags that nest, are not closed, or exceed 500 per ship fail; unknown
  attributes and invalid values warn.
- `ravi-view` without `widget` uses the view's `layout.widget`, or the
  default card with a warning when it is unavailable.
- An unavailable view fails only when the widget has required fields.
- `ravi-widget data` that is not one JSON object, or holds a wrong type, fails
  the ship; a valid one is prerendered at the tag's `heading-level`.
- `ravi-widget data` with a person, email or phone value on a `public` route
  warns `KIT_PERSONAL_DATA_PUBLIC`; on any other route it does not.
- `ravi-widget data` with a widget that has row actions warns
  `KIT_ACTIONS_NEED_VIEW` and its prerender has no action buttons; a widget
  without them, or on a `ravi-view`, does not warn.
- Tags with no theme pointer in effect warn `KIT_THEME_DEFAULT` once per
  ship; `--theme none`, an explicit theme or one in effect do not, nor does a
  page without tags.
- A shipped `ravi-widget data` hydrates to one card: the runtime mounts after
  the parser added the prerender (regression: two `<article>`s with the same
  ids), and `ravi-view` rows replace its loading line.
- An `example.json` phone whose last 8 digits are zeros is invented and does
  not warn; the `EXAMPLE_PERSONAL_DATA` hint is per kind and its example
  passes the check.
- `heading-level` is checked on `ravi-view` and `ravi-widget`; `page-size`
  takes 1 to 200 and warns above 200 that 200 is used.
- `ravi-form fields` naming a column the view does not project fails.
- `ravi-chart` without `chart` or with a non-uuid one fails; a chart the
  shipping user cannot read warns `KIT_CHART_UNAVAILABLE` and still ships with
  `ravi.bases.charts.data` paired with its `chartId` in `kit.actions`.
- `search` and `searchable` are known `ravi-view` attributes.

## Widget code

- `widget.js` over 131072 bytes, that does not parse (also once escaped for
  inlining), imports anything, has no named `mount` export, or loads remote
  script (`<script src=` in a string, `importScripts`, `new Worker`) fails to
  compile with the matching `WIDGET_JS_*` code on `widget.js` with a line.
- `scriptActions` in `widget.json` is `WIDGET_JS_ACTIONS_UNSUPPORTED`; a
  `ravi-canvas` without `widget.js` is `WIDGET_CANVAS_WITHOUT_SCRIPT`; a
  `ravi-canvas` without `label` is `A11Y_CANVAS_LABEL`.
- A widget without code compiles to the same hash as before widgets had
  code; adding `widget.js` changes the hash and sets `script { sha256, bytes
  }`. The code is never in the `#ravi-kit` JSON.
- `ravi-canvas` renders `role="region"` with an accessible name, no children,
  and `--ravi-canvas-height` only for a valid CSS length.
- The kit inlines each widget's code once per file in a `text/plain` block
  whose text cannot close it (`</script` and `<!--` escaped); a re-ship
  replaces the block. An unaudited version (no audit, a failing one, or one
  for another `widget.js`) is `KIT_WIDGET_UNAUDITED` with `widget` and an
  absolute `url` to its Library page, inside `422 KIT_INVALID`.
- In the runtime, `mount` runs once per card with a frozen `ctx`, the module
  is imported once per sha, `update` runs only for the card whose record
  changed, the card element and what the code drew survive a re-render, and
  `destroy` runs when a card leaves and when the tag is removed.
- A throw, a failed import, a module without `mount` or code missing from
  the page fires `ravi:error` (`widget_script`) on that card only; the other
  cards keep their code. A capture imports nothing.
- The Console audit frame is `sandbox="allow-scripts"` without
  `allow-same-origin`, its policy fetches nothing, and the parent ignores a
  message without its token. `serious` and `critical` violations fail;
  a thrown error blocks a publish and is not stored.

## Kit, runtime and presentation

- A file with no tags, no Library theme and nothing injected before comes
  back `changed: false` without `html`; shipping a downloaded page again gives
  the same bytes.
- Only a `private` route following the pointer is live; `ravi.pages.theme.get`
  is then in the page's `kit.uses` and never in the response `uses`.
- A live file without tags gets the theme-live script, never the runtime.
- `uses` holds exactly the ids the tags need (`console/pages/publish`).
- `runtime.generated.ts` is stale when a file either script bundles, the
  build script or `tsconfig.json` changed; the runtime fits 112 KB and the
  theme-live script 4 KB minified, and neither holds `</script` or `<!--`.
- The runtime refuses locally a Bases id the kit's `actions` does not pair
  with that view (`charts.data`: with that `chartId`), never refuses `ravi.pages.theme.get` (listed in `kit.uses`
  or not), keeps at most 60 calls a minute, and retries `busy` at 2, 4 and
  8 s.
- Polling runs every 30 s, never while hidden. With `views.version` declared
  the view reads the fingerprint every 5 s and re-reads rows only when it
  changed; a refused version read falls back to the 30 s poll without an
  error.
- `where` takes `= != > >= < <= ~` by column type and refuses an operator the
  column cannot take (`invalid_filter`, inline, no query); changing `where`,
  `search` or `sort` re-queries; `searchable` keeps focus while typing.
- The table edits every writable type but person and ref with a labelled
  editor; cards edit only select, status, checkbox and approval; the record
  dialog sends only changed fields and the body apart from `values`.
- The calendar queries one month, marks today, opens the record dialog from
  an entry and announces the month it moves to; the form layout reads no rows.
- Approval cells offer "Aprovar"/"Recusar" only with `capabilities.approve`
  and while undecided, "Pedir aprovação" to writers when empty or rejected;
  `approval_forbidden` keeps the other editors. Agent cells are never
  editors and show "Preenchendo…"/"Erro" as text.
- `ravi-chart` draws a captioned figure, an `img` svg named by kind and
  chart, a `<title>` per mark, a legend for two or more series and a hidden
  table of every group; it re-reads every 60 s while visible and redraws only
  on change.
- A `ravi-view` removed or moved before its first render starts no query or
  poller, and `ravi.ready` still resolves (after the moved tag renders).
- Unknown layouts render as list; a board without a select or status group
  renders as list; table ignores the widget.
- Writes are optimistic with an idempotency key; a conflict resends once when
  the record is unchanged, else adopts the current one.
- Two changes to one row inside one round trip: the second goes out over the
  version the first returned, the latest choice is saved and nothing reports
  a conflict.
- A `ravi-form` submit keeps the submit button focusable (`aria-disabled`)
  while saving, ignores a second submit, announces the success and leaves
  focus on the button.
- The live theme swaps `#ravi-theme` only on a different hash and keeps the
  snapshot on any error. The theme-live script does the same alone, adds
  nothing to `window.ravi`, and asks nothing when the runtime is on the page.
- Presentation is strict, at most 16 KiB and 100 widgets; `theme` is null for
  the default theme and for `none`; `themeSource` is optional, and a stored
  presentation without it still parses.
- A changed theme item or version since the route's last publish adds the
  warning; `outdated` lists widget version and runtime drift, and theme drift
  by source: `effective` against the effective theme's hash (a theme set
  after a ship with none too), `explicit` against a newer version of the same
  item with another hash, `none` never.

## Tests

- `bun test src/shared/widgets`
- `bun test src/server/console/pages/kit src/server/console/widgets`
- `bun test src/pages-runtime` (happy-dom; also checks that
  `runtime.generated.ts` is not stale; `scripts.test.ts` covers widget code).
- `bun test src/shared/widgets/script src/features/widgets` (the static
  check, the audit frame document and messages, the editor's `widget.js` tab
  and the item page's audit section).
- With `LIBRARY_TEST_DATABASE_URL` set, `library-tools.db.test.ts` runs
  against a migrated database; `kit.db.test.ts` also needs
  `BASES_TEST_DATABASE_URL`.
