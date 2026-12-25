---
id: console/widgets
title: "Widgets and org themes: formats, rendering and the page runtime"
kind: capability
domain: console
capability: widgets
capabilities:
  - themes
  - widgets
  - generated-ui
  - accessibility
tags:
  - widgets
  - themes
  - pages
  - bases
  - library
  - accessibility
  - design-tokens
owners:
  - ravi-console
status: draft
normative: true
---

# Widgets and org themes

## Intent

An organization's pages look like the organization and draw its records the
same way everywhere. A theme (Library kind `theme`) is the organization's
design tokens; a widget (Library kind `widget`) is a declarative template that
draws one record. An agent writes a page with three tags (`ravi-view`,
`ravi-widget`, `ravi-form`); `ravi pages ship` turns them into a working page
with the theme, the pinned widget versions and the page runtime, in the page
itself (no iframe). Templates are data, never code: a closed catalog of
pieces that the renderer owns, so markup, styling, ARIA and the attributes
agents read are the same on every page. A widget may also hold `widget.js`,
one ES module that enhances the rendered card (a chart in a `ravi-canvas`, an
interaction the pieces do not offer). It never replaces the template: the
template still renders the card first (prerender, static HTML, captures), and
the code runs on top of it, read-only. Only an org `owner` or `admin`
publishes a version with code, and an accessibility audit (axe-core over the
card with its code running) must pass before a page can ship it.

This spec owns the formats, the compilers, rendering, field matching, the
page tags, the runtime and presentation. Who may publish, propose, review and
set the active theme is `console/library` (Themes and widgets, Theme
pointers); it is not repeated here.

## Related

- `console/library`: kinds `theme` and `widget`, their files, publish and
  review, theme pointers and `resolveEffectiveTheme`.
- `console/pages/publish`: the page kit endpoint (`POST /api/cli/pages/kit`),
  `GET /api/cli/pages/outdated` and presentation metadata on finalize.
- `console/pages/connectors`: the connector dialect the runtime calls and
  `ravi.pages.theme.get`.
- `console/bases`: `layout.widget` on a view, `ravi bases views bind`.

## Shared engine

`src/shared/widgets/` is the only implementation of themes and widgets. The
Library (publish and proposals), the page kit, the Library tools, the Console
UI and the page runtime import it; nothing else compiles a theme, parses a
template or renders a record.

| Module | Holds |
| --- | --- |
| `types.ts` | Diagnostics, field types and roles, display lists, compiled shapes, `PageKit`, `PagePresentation`, option colors |
| `theme/` | `compileTheme`, the token table, contrast, `fields.json`, the logo sanitizer, the default theme |
| `template/` | the pieces catalog, parser, compiler, `widget.json`, the accessibility lint, `set`, the agent catalog text |
| `matching.ts` | `matchFields`, `parseFieldsAttribute` |
| `render/` | record and default-card rendering to a VNode tree, value formatting, static data, messages, the preview document |
| `pieces.css.ts` | the pieces stylesheet |

- A diagnostic is `{ severity: "error"|"warning", code, message, file?, line?,
  column? }`; messages are English and say what to change. Any `error`
  refuses the operation; warnings never do.
- Option colors are `gray, brown, orange, yellow, green, blue, purple, pink,
  red`.

## Theme

### theme.json

A closed subset of W3C Design Tokens (DTCG). Groups and tokens take `$type`,
`$value`, `$description`, `$extensions` and `$deprecated`; the root also takes
`$schema`, `$description` (the Library description) and
`$extensions.ravi = { name (≤ 120), locale (BCP 47, default pt-BR), density
(comfortable | compact) }`.

The token table is closed; every token compiles to one CSS custom property.
Colors exist per mode (`color.light.*` and `color.dark.*` share the variable):

| Tokens | CSS variables |
| --- | --- |
| `color.<mode>.background.{primary,secondary,tertiary,inverse,info,success,warning,danger}` | `--color-background-*` |
| `color.<mode>.text.{same eight}` | `--color-text-*` |
| `color.<mode>.border.{primary,secondary}`, `ring.primary` | `--color-border-*`, `--color-ring-primary` |
| `color.<mode>.accent.base`, `accent.text` | `--ravi-color-accent`, `--ravi-color-on-accent` |
| `color.<mode>.option.<color>.{background,text}` | `--ravi-option-<color>-bg`, `--ravi-option-<color>-text` |
| `font.sans`, `font.mono` | `--font-sans`, `--font-mono` |
| `font.weight.{normal,medium,semibold,bold}` | `--font-weight-*` |
| `font.size.{xs,sm,md,lg}`, `font.size.heading.{sm,md,lg,xl}` | `--font-text-*-size`, `--font-heading-*-size` |
| `radius.{xs,sm,md,lg,xl,full}`, `border.width.regular` | `--border-radius-*`, `--border-width-regular` |
| `shadow.{sm,md,lg}` | `--shadow-*` |
| `space.1`..`space.6`, `layout.laneWidth` | `--ravi-space-1..6`, `--ravi-lane-width` |

The unprefixed names are the MCP Apps host style variables; `--ravi-*` are
Ravi's own. Two variables are fixed and not tokens: `--ravi-focus-width: 2px`
and `--ravi-touch-target: 24px`.

- An unknown path or key is an error (`THEME_UNKNOWN_TOKEN`,
  `THEME_UNKNOWN_KEY`); so is a `$type` that is not the token's
  (`THEME_TYPE_MISMATCH`) and bad metadata (`THEME_META_INVALID`).
- Values are parsed and written back from the parsed form, never copied:
  color is a hex or a DTCG `srgb` object (`colorSpace`, `components`,
  `alpha`, `hex`); fontFamily is one name or an array of at most 16, each
  `^[A-Za-z0-9 _-]{1,64}$` (no quotes or commas); fontWeight is 100-900 or a
  DTCG weight name; dimension is `px` or `rem`, at most 10000, non-negative
  except shadow offsets and spread; shadow is one layer or at most 4, with
  `inset`, and no alias inside. Any value holding `url(`, `@`, `;`, `\`,
  `<`, `>`, a brace outside a whole alias, or a control character is
  `THEME_UNSAFE_VALUE`; other bad values are `THEME_VALUE_INVALID`.
- An alias is a whole value `{path}` to a token of the same type, at most 8
  hops, no cycles (`THEME_ALIAS_UNKNOWN`, `THEME_ALIAS_TYPE`,
  `THEME_ALIAS_CYCLE`, `THEME_ALIAS_DEPTH`).
- A token the file omits, or one that fails, takes the default theme's value,
  so the CSS always defines every variable.
- Files other than `theme.json`, `fields.json`, `logo.svg` and `README.md`
  are `THEME_UNKNOWN_FILE` warnings in the compiler (publish refuses them,
  `console/library`); a missing `theme.json` is `THEME_FILE_MISSING`; a
  missing `$description` is a `THEME_DESCRIPTION_MISSING` warning here, and
  publish still requires a description.

### Compiled CSS

`compileTheme(files)` answers `{ theme, diagnostics, draft }`; `theme` is null
on any error, and `draft` is the same compilation for editors and
`themes check`. The CSS is:

```css
@layer ravi.theme, ravi.pieces;
@layer ravi.theme {
  :root { /* fixed, mode-independent and light variables */ }
  :where(ravi-view, ravi-widget, ravi-form, .ravi-dialog) { color-scheme: light; }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) { /* dark */ }
    :root:not([data-theme="light"]) :where(ravi-view, ravi-widget, ravi-form, .ravi-dialog) { color-scheme: dark; }
  }
  :root[data-theme="dark"] { /* dark */ }
  :root[data-theme="dark"] :where(ravi-view, ravi-widget, ravi-form, .ravi-dialog) { color-scheme: dark; }
  :root[data-ravi-density="compact"] { /* space × 0.75 */ }
}
```

A compact theme also gets `[data-ravi-density="comfortable"]` with the
unscaled spaces. The theme hash is the sha256 of the CSS. Layers keep page
CSS (unlayered) above both theme and pieces.

The theme never repaints the page itself: it sets variables on `:root` and
`color-scheme` only on the tags and the runtime's dialogs (mounted on
`<body>`), which switch with the dark values. An org
theme reaches every page, also pages written before it with
`body { background: #fff }` and no text color; those keep their own canvas,
text and controls in dark mode. A page that uses the variables for both its
background and its text follows dark mode; its unstyled links, scrollbars
and native controls keep the browser's light scheme unless the page sets
`color-scheme` itself.

### Contrast

WCAG 2.x relative luminance, checked in light and dark. Any failing pair is a
`THEME_CONTRAST` error naming both tokens, the ratio and the minimum; a ratio
is never rounded up to pass.

The pairs are the ones the pieces stylesheet draws (36 per mode):

| Pairs | Minimum |
| --- | --- |
| text primary, secondary, tertiary on background primary and secondary | 4.5:1 |
| text primary on background tertiary (avatar initials) | 4.5:1 |
| each status text (info, success, warning, danger) on background primary, on background secondary (links and tone text in subtle cards and lanes) and on its own status background | 4.5:1 |
| text inverse on background inverse; accent text on accent base | 4.5:1 |
| each option text on its option background | 4.5:1 |
| border primary, ring and accent base on background primary and secondary | 3:1 |

A translucent color is composited over `background.primary`, itself over
white (light) or black (dark).

### fields.json

`{ "types": { <key>: <display> }, "roles": { <role>: <display> } }`, both
closed (`FIELDS_JSON_INVALID`, `FIELDS_UNKNOWN_KEY`,
`FIELDS_UNKNOWN_DISPLAY`). The first display listed is the default; a key the
file omits keeps it.

| Key | Displays |
| --- | --- |
| `status` | pill, steps, text |
| `select` | pill, text |
| `multi_select` | pills, text |
| `number` / `currency` / `percent` (by the column's format) | number, compact / currency, compact / percent, bar |
| `date` | date, relative, datetime |
| `person` | avatar-name, initials, name |
| `url` | link, domain |
| `checkbox` | check, yes-no |
| role `image` (url) | cover, thumb |
| role `avatar` (url, person) | circle, square |
| role `highlight` (number) | big |
| role `progress` (number) | bar, ring, percent |
| role `rating` (number) | stars, number |

A field's display is the piece's `display` attribute, else its role's rule,
else its type's rule, all from the theme that applies to the page.

### Logo

`logo.svg` is at most 64 KiB (`LOGO_TOO_LARGE`) with a single `<svg>` root
(`LOGO_INVALID`). It is rebuilt from an allowlist of elements and attributes:
`on*`, scripts, foreign content and every reference except a local `#id` or
`url(#id)` are removed, each removal a `LOGO_SANITIZED` warning. The result is
a `data:image/svg+xml;base64` URL, only ever drawn through `<img>`.

### Default theme

"Ravi": ink `#17202a` on `#fbfcfd`, accent `#14635a`, a designed dark
palette, system font stacks, locale `pt-BR`, density comfortable. Every
contrast pair passes in both modes. It is what `themes init` writes
(`GET themes/default`), the fallback for omitted tokens, and the theme of a
page with tags when no Library theme applies.

## Widget

### Files

- `widget.json` (required): `name` (1-120), `description` (1-1024), `fields`
  (at most 40), `variants` (subset of `compact`, `default`, `detail`, MUST
  include `default`; default `["default"]`). A field key matches
  `^[a-z][a-z0-9_]{0,62}$` and is not `item`; a field takes `type` (one of
  `text, number, checkbox, date, select, multi_select, status, url, email,
  phone, person, ref`), `role` (compatible with the type: image ← url, avatar
  ← url or person, highlight, progress and rating ← number), `required`
  (default false), `label` (≤ 80, default the key humanized) and
  `description` (≤ 200). Unknown keys are errors (`MANIFEST_*`).
- `widget.html` (required): the template.
- `example.json` (optional): one record or `{ "records": [...] }` (at most
  20) in the static-data shape (`EXAMPLE_JSON`, `EXAMPLE_SHAPE`,
  `EXAMPLE_TOO_MANY`). A value that looks like a real e-mail or a phone number
  of 8+ digits is an `EXAMPLE_PERSONAL_DATA` warning, except reserved domains
  (`example.com|org|net` and the `.example`, `.test`, `.invalid` and
  `.localhost` names) and invented phone numbers (the last 8 digits are
  zeros: `+55 11 90000-0000`, `+5500000000000`, `(00) 0000-0000`). The
  warning's hint is per kind and its example passes the check: e-mail
  `ana@example.com`, phone `+55 11 90000-0000`. Value types
  are checked by `widgets check` and `preview`, not by publish.
- `widget.js` (optional): the widget's code (Code, below).
- `README.md` (optional).

`compileWidget(files, { ref })` answers `{ widget, manifest, example,
diagnostics }`. The compiled widget's hash is the canonical JSON of its
fields, variants and actions (source lines excluded), plus the sha256 of
`widget.js` when there is one (a widget without code keeps the hash it had).
A compiled widget with code carries `script: { sha256, bytes }`; the code
itself never travels in a compiled widget or in the `#ravi-kit` JSON.
`script` is absent (read as null) on kits shipped before widgets had code.

### Template grammar

- Content is pieces from the catalog, text, and blocks. Comments are ignored.
  Any other element is `TEMPLATE_UNKNOWN_ELEMENT` (with the piece to use for
  common HTML).
- Every piece is closed explicitly; `/>` is `TEMPLATE_SELF_CLOSING`.
- `style`, `class`, `id`, `on*`, `aria-*`, `data-*`, `role` and `tabindex`
  are `TEMPLATE_FORBIDDEN_ATTRIBUTE`: the renderer owns them.
- An attribute value is a literal from the piece's closed list, or exactly
  one whole `{field}` where the attribute takes a field of an accepted type;
  no interpolation inside a longer string, no filters in attributes.
- Text interpolation: `{path}`, `{path | f}`, `{path | f | g}` (at most two
  filters). `path` is a field key, or `item` / `item.<x>` inside
  `{#each}`. Filters: `date`, `relative` (date), `currency`, `number`,
  `compact` (number), `initials` (text, person). Values are always text.
- Blocks: `{#if path}…{:else}…{/if}`, `{#if !path}…{/if}`,
  `{#each path as item}…{/each}`. No `{:else if}`; `{#each}` has no
  `{:else}`. A block opens and closes in the same parent; blocks nest at most
  8 deep, elements at most 32. `{#each}` iterates `multi_select` (`item.name`,
  `item.color`, `item.id`), `person` (`item.name`, `item.displayName`,
  `item.id`) and `ref` (`item.type`, `item.id`) fields only.
- Literal braces are `&#123;` and `&#125;`.
- Variants: optional top-level `<ravi-variant name="…">` blocks. With blocks,
  content outside one is `TEMPLATE_OUTSIDE_VARIANT`, `default` is required
  (`TEMPLATE_VARIANT_DEFAULT_MISSING`), a block for a variant `widget.json`
  does not list is `TEMPLATE_VARIANT_UNDECLARED`, and a listed variant without
  a block is a `TEMPLATE_VARIANT_MISSING` warning that renders as `default`.
  Without blocks the whole file is `default`.
- An unknown field is `TEMPLATE_UNKNOWN_FIELD` with the closest key; a
  filter, display or `{#each}` on the wrong type is `TEMPLATE_FILTER_TYPE`,
  `TEMPLATE_ATTRIBUTE_FIELD` or `TEMPLATE_EACH_TYPE`.

### Pieces

`template/catalog.ts` is the single source; `catalogText` renders it for
agents (`GET widgets/catalog`).

| Piece | Renders | Attributes |
| --- | --- | --- |
| `ravi-card` | `<article>` named by its first title | `tone`: default, subtle, outline |
| `ravi-row` | children side by side, a column on narrow screens | `justify`, `align`, `gap`, `wrap` |
| `ravi-stack` | children stacked | `gap` |
| `ravi-grid` | responsive grid | `columns` 1-4, `gap` |
| `ravi-divider` | `<hr>`, no children | — |
| `ravi-title` | `<hN>`, N from context unless `level` | `level` 1-6, `size` sm, md, lg |
| `ravi-text` | `<p>` (`<span>` inline) | `tone`, `size`, `weight`, `lines` 1-3 |
| `ravi-field` | label and value by type; an editor when allowed | `name` (required), `label` hidden or visible, `display`, `editable="false"` |
| `ravi-badge` | short label | `tone` or `color` (one option color), never both |
| `ravi-image` | `<img>` | `src` (required: https literal or url field), `alt` (`decorative`, text ≤ 200, or a text, select, status or person field), `ratio`, `fit` |
| `ravi-avatar` | picture or initials | `src` (url field), `name` (text or person field) |
| `ravi-link` | `<a rel="noopener noreferrer">` | `href` (required: https, mailto or tel literal, or url, email or phone field) |
| `ravi-metric` | key number with caption | `value` (required, number field), `label` (≤ 80) |
| `ravi-progress` | `role="meter"` with the value as text | `value` (required, number field), `max` (number or number field) |
| `ravi-button` | `<button type="button">` | `action` (required): update, create, archive, open; `set`; `href` (open, url field); `variant`; `confirm="true"` |
| `ravi-canvas` | `<div class="ravi-canvas" role="region" aria-label data-ravi-canvas="<index>">`, no children: an empty region where `widget.js` draws | `label` (required: text ≤ 200, or a text, select, status or person field; the widget's name when the field renders empty), `height` (CSS length `px`, `rem`, `em` or `vh`, default `16rem`) |

Text, title, badge, link and button hold text and inline pieces only (text,
badge, image, avatar, link); links and buttons never nest.

### Actions and `set`

- Compiled actions are `{ verb, set?, href?, confirm, label }`, deduplicated
  in document order; `label` is the button's literal text.
- `update` needs `set`; `set` belongs to update and create, `href` to open,
  `confirm` to update, create and archive (`TEMPLATE_ATTRIBUTE_CONFLICT`
  otherwise). `archive` always confirms.
- `set` is `field=value` pairs separated by `;` on widget fields:
  status `@todo|@in_progress|@done` (the group's first non-archived option)
  or an option name; select an option name; text a literal; checkbox
  `true|false`; number a number; date `@today|@now`; person `@me`, create only
  (`SET_ME` otherwise). Other types cannot be set (`SET_TYPE`); also
  `SET_SYNTAX`, `SET_UNKNOWN_FIELD`, `SET_DUPLICATE`, `SET_VALUE`.
- Exec ids: update `rows.update`, create `rows.create`, archive
  `rows.archive`; open with `href` is a plain link; open without it is
  `rows.get` and a dialog with every projected column and the body as text.
- A button renders only when the view allows it: update needs every `set`
  column in `writeColumns`, create and archive the capability, open without
  `href` a record id. The confirmation text is built from the action (verb,
  record title, columns and values), never from the label.

### Accessibility lint

Run at compile, so publish refuses:

| Code | Rule |
| --- | --- |
| `A11Y_IMAGE_ALT` | `ravi-image` without `alt` |
| `A11Y_AVATAR_NAME` | `ravi-avatar` without `name` |
| `A11Y_BUTTON_TEXT`, `A11Y_LINK_TEXT` | a button or link without text every record has |
| `A11Y_COLOR_ONLY` | a `ravi-badge` with `tone` or `color` without text every record has; a `ravi-text` with `tone` and no text at all |
| `A11Y_HEADING_SKIP` | explicit title levels going down by more than one |
| `A11Y_CARD_TITLE` | a `ravi-card` without a `ravi-title`; a warning in the `compact` variant |
| `A11Y_CANVAS_LABEL` | a `ravi-canvas` without `label` |

Text every record has is literal text, an interpolation of a required or
checkbox field, of a field an enclosing `{#if field}` checks, or of an
`{#each}` item, an `{#if}` with such text in both branches, or an image whose
`src` and non-decorative `alt` always have a value. An optional field or an
`{#if}` without `{:else}` can render empty. An empty `ravi-text` draws nothing,
so it only needs text it can show.

### Code (`widget.js`)

`widget.js` is one ES module of at most 128 KiB (131072 bytes of UTF-8),
libraries bundled in. It exports `mount(card, ctx)` and may return
`{ update?(ctx), destroy?() }` (Runtime). The shared engine checks it
statically (`script/check.ts`, acorn, latest ECMAScript, module); every
diagnostic has `file: "widget.js"`, line and column, at most 10 per code:

| Code | Rule |
| --- | --- |
| `WIDGET_JS_TOO_LARGE` | over 131072 bytes |
| `WIDGET_JS_SYNTAX` | does not parse, or no longer parses once `</script` and `<!--` are escaped for inlining |
| `WIDGET_JS_IMPORT` | `import` declarations, `import()`, `export * from`, `export … from` |
| `WIDGET_JS_NO_MOUNT` | no named `mount` export (function, const or export specifier) |
| `WIDGET_JS_REMOTE` | a string or template with `<script` and `src=`, `importScripts`, `new Worker` or `new SharedWorker` (best effort: the guarantees are the publish rule and review) |
| `WIDGET_JS_ACTIONS_UNSUPPORTED` | `widget.json` declares `scriptActions`, reserved until code may write (`ctx.run` does not exist in v1) |
| `WIDGET_CANVAS_WITHOUT_SCRIPT` | a `ravi-canvas` in a widget without `widget.js` |

Inlined code is escaped by `escapeInlineScript`: `</script` becomes
`<\/script` and `<!--` becomes `<\!--`, which JavaScript reads the same in
strings, templates, comments and regular expressions without the `u`/`v`
flags. Template `ravi-button` actions keep working as before; they belong to
the runtime, not to the code.

Audit (decision J3): axe-core over the card rendered from `example.json` (else
values invented from the types), light and dark, every variant, with the
code mounted on each card. `pass` means no `serious` or `critical`
violation; the stored audit is `{ status, violations: [{ id, impact, help,
nodes }], scriptSha256, auditedBy, auditedAt }` with `nodes` the count of
elements. It runs in the Console, in an `<iframe sandbox="allow-scripts"
srcdoc>` (opaque origin; policy `default-src 'none'; style-src
'unsafe-inline'; img-src data:; script-src 'unsafe-inline' blob:;
form-action 'none'`, so the code fetches nothing) that posts the result back
with `postMessage`; the parent accepts only a message from that frame's
window carrying the token it put in the document. A run where the code
throws, the import fails or the frame does not answer in 20 s is shown and
blocks a publish, and is not stored. Storing and who may run it are
`console/library` (Widget code).

### Rendering guarantees

`renderWidget(widget, record, ctx)` and `renderDefaultCard` return a VNode
tree; the server serializes it and the runtime builds DOM from it. Whatever a
template says:

- The card is `<article aria-labelledby>` its first title; title levels start
  from the context's heading level. A title that renders empty reads
  "Sem título" (`untitled`), as the default card does, and so does the record
  title used in button names.
- Whitespace follows the parser: a word space inside text pieces, `{#if}`
  branches and `{#each}` items, trimmed only at an element's edges.
- Dates, in fields and in interpolations with or without `date`/`relative`,
  are `<time datetime="<ISO>">` (one per end of a range).
- A person shown as initials (the theme's `initials` display or the
  `initials` filter) keeps the full name: the initials are `aria-hidden` next
  to a `.ravi-sr-only` name; attributes (`alt`, names) use the name.
- Status and select always show the option name with the color; meters,
  progress and ratings carry their value as text.
- A button's accessible name is "<label>: <record title>" (the visible label
  first). The label is the content's text, an image counting as its `alt`;
  content that renders empty shows the action's verb ("Arquivar"). Buttons
  the view does not allow are left out; without interactivity (a prerender)
  they render disabled. Open with `href` renders as a link.
- A link whose text renders empty shows its address; a badge that renders no
  text is left out.
- The record root has `data-ravi-row="<rowId>"`; every field
  `data-ravi-field="<key>"` and `data-ravi-value` (ISO date, plain number,
  option name, ids).
- Elements and attributes pass an allowlist; URLs keep only `http`, `https`,
  `mailto` and `tel`; links get `rel="noopener noreferrer"`; images
  `referrerpolicy="no-referrer"` and `loading="lazy"`.
- Editors (`<select>` for select and status, checkbox) appear only for a
  field not `editable="false"`, on an interactive render, in a column the
  view lets the viewer write.
- The default card (no widget): the title is `card-title` or the first text
  column, the view's cover, then the `card-fields` columns (default: the next
  4 projected columns; at most 8) with visible labels.
- Messages are pt-BR for a locale starting with `pt`, else English.

The pieces stylesheet (`@layer ravi.pieces`) uses only theme variables with
the default theme's values as fallbacks. Every surface that sets the theme's
text color sets its background too (`ravi-view`, `ravi-widget` and
`ravi-form` paint `background.primary`), so dark tokens never put light text on
the page's light background; nothing outside the tags is painted. Badges and
status steps show the option colors over their own surface. It has a visible
`:focus-visible` outline
(`--ravi-focus-width`, `--color-ring-primary`), 24px minimum targets,
`.ravi-sr-only`, no motion under `prefers-reduced-motion`, borders and focus
kept under `forced-colors`, and rows that reflow at narrow widths without
horizontal scroll.

### Values and static data

From a view, values are in the Bases API shape. Static data (`<ravi-widget
data>`, `example.json`, `--data` of preview) is normalized by
`normalizeStaticRecord`: text, url, email, phone strings; numbers; booleans;
date `YYYY-MM-DD`, an ISO instant or `{start, end}`; select and status a name
or `{ name, color?, group? }` (groups guessed from names, colors stable by
hash); multi_select an array of those; person a name, `{ name, avatarUrl? }`
or an array; ref `{ type, id }` or an array. Unknown keys are ignored; a
wrong type is an error in check, preview and the ship's prerender and is
dropped at runtime.

## Field matching

`matchFields({ fields, columns, explicit })` maps widget fields to view
columns. For each field, in order: the explicit map (the tag's `fields`, over
the view's `layout.widget.fields` when the tag names the view's own widget);
a column with the same key and a compatible type; a column whose name or key,
lowercased without accents and with spaces as `_`, equals the field key or
label; the only unused column of exactly the field's type.

| Widget type | Accepts columns |
| --- | --- |
| text | any |
| number, checkbox, status, multi_select, url, email, phone, ref | the same type |
| date | date, created_time, updated_time |
| select | select, status |
| person | person, created_by, updated_by |

An explicit map to a missing column is `WIDGET_FIELD_COLUMN_MISSING`, to an
incompatible one `WIDGET_FIELD_INCOMPATIBLE`, of a field the widget lacks
`WIDGET_FIELD_UNKNOWN`. A field left unmatched is `WIDGET_FIELD_MISSING`: an
error when required, a warning (renders empty) when optional; the message
lists the candidate columns as `key: type`. `parseFieldsAttribute("a:b,c:d")`
reports `FIELDS_ATTRIBUTE_SYNTAX` and `FIELDS_ATTRIBUTE_DUPLICATE`. The same
matcher checks the ship, a view's `layout.widget` and the scaffold.

## Page tags

Agents write these in page HTML; the kit resolves them at ship. Tags never
nest (`KIT_TAG_NESTED`), are closed explicitly (`KIT_TAG_UNCLOSED`) and one
ship takes at most 500 (`KIT_TOO_MANY_TAGS`). Besides their own attributes
they take `id`, `class`, `style`, `hidden`, `title`, `lang`, `dir`, `slot`,
`data-*` and `aria-*`; anything else is a `KIT_ATTRIBUTE_UNKNOWN` warning,
and a bad value of a checked attribute a `KIT_ATTRIBUTE_INVALID` warning. A
widget ref is `<slug>` (the page project's widget, else the org's),
`org/<slug>` or `<project>/<slug>`; its current published version is pinned.

| Tag | Attributes |
| --- | --- |
| `ravi-view` | `view` (uuid, required), `layout`, `widget`, `fields`, `variant`, `group-by`, `card-title`, `card-fields`, `columns`, `sort`, `where`, `search`, `searchable`, `create`, `archive`, `readonly`, `heading-level`, `page-size` |
| `ravi-widget` | `use` (required), `data`, `variant`, `heading-level` |
| `ravi-form` | `view` (uuid, required), `fields`, `submit-label`, `success` |
| `ravi-chart` | `chart` (uuid, required) |

- `ravi-view` without `widget` uses the view's `layout.widget`; when that
  item is unavailable it draws the default card (`KIT_LAYOUT_WIDGET_UNAVAILABLE`
  warning). `widget=""` is `KIT_WIDGET_REQUIRED`. `fields` without a widget is
  `KIT_FIELDS_UNUSED`. A variant the widget lacks is `KIT_VARIANT_UNKNOWN`
  and renders `default`.
- A view the shipping user cannot describe is `KIT_VIEW_UNAVAILABLE`: an
  error only when the widget has required fields, else a warning. A missing
  or non-uuid `view` is `KIT_VIEW_REQUIRED` or `KIT_VIEW_INVALID`.
- `ravi-widget` takes static `data`: one JSON object keyed by widget field
  (`KIT_DATA_INVALID`), the same for every visitor, prerendered at ship (at
  its `heading-level`, default 2, as the runtime renders it). On a `public`
  route, a non-empty value for a person, email or phone field is a
  `KIT_PERSONAL_DATA_PUBLIC` warning: it ships in the HTML to anyone.
  Static data has no row, so the widget's row actions (update, create,
  archive, and open without `href`) are left out of it; a widget that has any
  is a `KIT_ACTIONS_NEED_VIEW` warning naming their labels ("…'s actions
  ("Concluir") only appear on a view's rows; with data they are left out"),
  pointing at `<ravi-view view widget>`.
- Tags with no Library theme in effect (no pointer, `--theme` not given) are
  one `KIT_THEME_DEFAULT` warning per ship, without `path`; `--theme none` is
  silent.
- `heading-level` is 1 to 6 and `page-size` 1 to 200; any other value is a
  `KIT_ATTRIBUTE_INVALID` warning and is ignored, except a `page-size` above
  200, which warns that 200 is used (the runtime clamps it).
- `ravi-form` `fields` lists column keys; one the view does not project is
  `KIT_FORM_FIELD_MISSING`.
- `ravi-chart` draws one Bases chart (`console/bases` Charts). A missing or
  non-uuid `chart` is `KIT_CHART_REQUIRED` or `KIT_CHART_INVALID` (errors).
  The kit reads the chart's data as the shipping user; a chart that user
  cannot read is a `KIT_CHART_UNAVAILABLE` warning and still ships (the page
  shows it to the viewers its view admits). The tag is prerendered as a
  loading status.
- A widget that no longer compiles is `KIT_WIDGET_INVALID`. A widget or theme
  ref that names nothing is `KIT_WIDGET_NOT_FOUND` / `KIT_THEME_NOT_FOUND`,
  another project's item `…_OUT_OF_SCOPE`, an archived or never published one
  `…_UNPUBLISHED`; a theme that no longer compiles reports its compile
  errors.

## Page kit

The endpoint, its access, request and response, the rewrite steps and `uses`
derivation are `console/pages/publish` (Page Kit). The contract here:

- A Library theme, when one applies, is injected in every HTML file; pages
  with tags and no Library theme get the default theme; a file with neither
  is not touched. Pages with tags also get the pieces style. The kit JSON
  goes in pages with tags or a live theme. Pages with tags get the runtime;
  pages with only a live theme get the small theme-live script instead
  (`<script id="ravi-runtime" data-ravi-runtime="theme-live">`), which reads
  the same kit JSON and only refreshes `#ravi-theme`.
- `--theme none` ships no Library theme; `--theme <ref>` that theme;
  otherwise the effective pointer (project, else org).
- The theme is live only on a `private` route following the pointer
  (`kit.theme.live`, `ravi.pages.theme.get` in the page's `kit.uses`). The
  exec host allows that id on every release, so the response `uses` never
  holds it: declaring it would give a release that declares nothing an
  explicit allowlist and drop the curated platform ids. Everything else keeps
  the shipped snapshot until the route is shipped again.
- Prerenders use the theme's locale, time zone `America/Sao_Paulo` for `pt`
  locales (else UTC), no capabilities and no interactivity. `ravi-view` gets
  a loading status in the theme's locale; `ravi-form` keeps its content.
- The kit JSON is `PageKit { v, runtime, locale, theme, widgets, instances,
  actions, uses }`: compiled widgets by ref, each tag's `{ tag, view, widget,
  fields, variant, chart? }` by `data-ravi-id` (`chart` on `ravi-chart`, with
  `view: null`), and `actions` pairing each Bases id with its view
  (`{ id, viewId }`) or, for `ravi.bases.charts.data`, with its chart
  (`{ id, chartId }`).
- Widget code: for each widget with `script` used in a file, the kit inlines
  once per file, after the runtime, `<script type="text/plain"
  id="ravi-widget-js-<first 16 hex of the sha256>"
  data-ravi-widget="<owner>/<slug>@<version>">` with the escaped code. The
  prerender is unchanged. A re-ship removes earlier code blocks with the other
  kit blocks.
- A widget with code whose version has no passing audit for its `widget.js`
  is `KIT_WIDGET_UNAUDITED`: an `error` diagnostic in the usual `422
  KIT_INVALID` response, one per tag that uses it, with the tag's `path`,
  `line`, `column`, `widget: "<owner>/<slug>@<version>"` and `url`: the
  absolute https Console URL of the widget's Library page, where an org owner
  or admin runs the audit, under the organization's segment
  (`/<org>/library/org/<slug>?kind=widget`, or
  `/<org>/p/<projectId>/library/<projectSlug>/<slug>?kind=widget`). The message
  holds the URL too.

## Runtime

`ravi.js` (`src/pages-runtime/`, entry `index.ts`) and the theme-live script
(entry `theme-live.ts`) are built by `bun run pages:runtime:build` into
`src/server/console/pages/kit/runtime.generated.ts`: the version, each
script's JS and sha256, and one source hash over every file either bundle
includes plus the build script and `tsconfig.json`, so a test fails while the
generated file is stale. Minified budgets: 112 KB (114688 bytes) for the
runtime (it embeds the shared renderer, the widget-code loader and, since
1.1.0, the chart renderer, calendar, editors and record dialog; the 60 KB
of the widgets contract is not met) and 4 KB for the theme-live script; neither contains `</script` or `<!--`. The
kit inlines the runtime in files with tags and the theme-live script in files
with only a live theme. The version is pinned in the presentation and sent as
`x-ravi-runtime`.

- It merges into `window.ravi` without replacing what is there:
  `version`, `ready`, `exec(id, input, { quiet })`, `bases.view(id)`,
  `bases.chart(id)` (`{ id, data() }`: one `ravi.bases.charts.data` read), `el`,
  `render(widgetRef, record, opts)`, `theme { locale, density, hash,
  setMode("light"|"dark"|"auto") }`. It sets `<html lang>` from the kit when
  missing and `data-ravi-density="compact"` for compact themes. `ready`
  resolves after every tag's first render; a tag removed before it renders
  does not hold it, and a tag moved before it renders counts with its new
  mount.
- Elements render in light DOM. Calls go to `POST /_ravi/connectors/exec`. A
  Bases id the kit's `actions` does not pair with that view (or, for
  `ravi.bases.charts.data`, with that `chartId`) fails locally
  (`not_declared`) before any request; ids outside `ravi.bases.*`
  (`ravi.pages.theme.get` among them) are never refused locally, whether or
  not `kit.uses` lists them. At most 60 calls a minute per page (calls over it
  wait for a slot); `busy` retries after 2, 4 and 8 s (±25% jitter) with the
  same input. Error kinds: session, denied, consent, paused, conflict,
  invalid, gone, busy, link, unsupported.
- A live theme is fetched once per load, quietly; a different hash swaps the
  `#ravi-theme` text, and any error (or `{ none: true }`) keeps the snapshot.
  The theme-live script does only that, once the document is parsed: it reads
  `#ravi-kit`, sets `<html lang>` from the theme's locale when missing, calls
  `ravi.pages.theme.get` through the runtime's exec client (same endpoint,
  header, retries and budget), adds nothing to `window.ravi`, and does nothing
  when the runtime is on the page (`ravi.version` is set).
- `ravi-view` describes the view, then queries it: `page-size` default 50,
  at most 200; `sort` is `key,-key2` (at most 3); `where` is pairs separated
  by `;`, ANDed with the view's filter. Operators: `=` (`eq`; `contains` for
  multi_select and person; `state_in` for approval and agent), `!=` (`neq`
  for text-like, number, select, status, created_by and updated_by;
  `not_contains` for multi_select and person; the other value for checkbox;
  `{ not }` otherwise), `>` `>=` `<` `<=` (`gt|gte|lt|lte` on numbers,
  `after|on_or_after|before|on_or_before` on dates) and `~` (`contains` on
  text, url, email, phone, multi_select and person). Values: `@me`, `@today`,
  `@now`, `@todo|@in_progress|@done`; an empty value is `is_empty` (`key!=` is
  `is_not_empty`). Unknown keys and an operator the column cannot take are
  `invalid_filter`, shown inline before any query. `search` is sent as the
  query's `search` (trimmed, at most 200 characters). `searchable` adds a
  `role="search"` box labelled "Buscar" before the collection; typing
  re-queries after 300 ms and keeps focus and caret. Changing `where`,
  `search` or `sort` on the element re-queries (`search` also updates the
  box); rows of a replaced query are ignored.
- Near-live: when the kit pairs `ravi.bases.views.version` with the view, one
  poller per view reads the fingerprint every 5 s while the page is visible
  and re-reads the loaded rows (one query, up to 500) only when it changed;
  the first read sets the baseline and refreshes once. A version read refused
  as denied, gone, unsupported or invalid quietly falls back to the 30 s poll
  for that view. Without the version id the view polls rows every 30 s.
  Neither polls while the page is hidden (it polls on becoming visible) or
  after the session expired, and both skip a tick once the page made 45 calls
  in the last minute, so near-live stays inside the 60-call budget. A
  `ravi-view` removed or moved while it loads starts nothing more: no query,
  no poller.
- Layouts are list, board, table, gallery, calendar and form; any other
  renders as list. A board whose `group-by` (else the view's) is not select
  or status renders as list; its lanes follow the option order, each a
  `<section>` headed "Name (count)", plus "Sem valor" when it has rows or the
  column is a select. Table ignores the widget and shows `columns`. Gallery
  uses the view's cover only when the view's own layout is gallery. Calendar
  uses the view layout's `dateProp`, else the first date, created_time or
  updated_time column (none: list); it is a month table (`aria-labelledby`
  its heading "outubro de 2026", weekday `<th scope=col abbr>`), queries only
  that month (`on_or_after` the 1st, `before` the next 1st, ANDed with
  `where`), marks today with `aria-current="date"` and a visually hidden
  "19 de outubro, hoje", lists each row on its start day as a button that
  opens the record dialog, and has "Mês anterior"/"Próximo mês" buttons that
  re-query and announce the month with the loaded count. Form draws the
  create form of the writable columns with the view layout's `title`,
  `description`, `submitLabel` and `successMessage`, reads no rows and does
  not need row read. `heading-level` (default 2) is the level of the view's
  own headings (board lanes, the calendar month, the form title); card titles
  take the next level on a board and that level elsewhere.
- `readonly` hides every write; `create` adds a create control; `archive`
  adds an archive control only without a widget (a widget uses its own
  button). Board moves need `group-by` writable and offer a "Mover para…"
  menu (arrow keys, Esc) besides drag. Dialogs are native `<dialog>` with
  focus kept inside.
- Editors, on columns the viewer may write: cards edit select, status,
  checkbox and approval in place; the table edits every writable type except
  person and ref (text, url, email, phone, number and date as inputs of that
  type, `datetime-local` for dates with time, multi_select as a fieldset of
  checkboxes named by its legend, select and status as selects, checkbox).
  Every editor has a label (visually hidden in a table cell). A date range
  is not edited inline. A number that does not parse announces "Valor
  inválido." and writes nothing.
- The record dialog ("Abrir" on default cards and table rows when the view
  projects the body or a writable column the card cannot edit; a widget's
  `open` without `href`; a calendar entry) reads the row with `rows.get`
  when declared (else the query row), shows the columns the viewer cannot
  edit as a `<dl>`, the body as text when read-only, and a form of the
  writable columns and the body (a textarea) that starts from the row and
  sends only what changed (a cleared field is null; the body goes as the
  write's `body`, apart from `values`). "Salvar" announces "Salvo." and
  closes; focus returns to the opener.
- Approval cells show the state as a pill with text ("Pendente",
  "Aprovado", "Recusado"). When the viewer's `capabilities.approve` holds the
  column and the state is not decided, the cell offers "Aprovar" and
  "Recusar": a dialog with an optional note ("Observação (opcional)", at most
  1000 characters) writes `{ state, note? }` and announces "Aprovado."/
  "Recusado.". A writer sees "Pedir aprovação" when the cell is empty or
  rejected, which writes `"pending"` at once. A refused decision
  (`approval_forbidden`) is announced and keeps the viewer's other editors.
  Agent cells show the value shaped by the column's `output` with a
  "Preenchendo…" or "Erro" badge (the error text visually hidden and in
  `title`) and are never editable.
- Writes are optimistic with an idempotency key per logical write, and focus
  returns to the same control (or its record) after the re-render. Writes to
  one row go out one at a time: a change made while another is in flight goes
  out over the version that one returned, so the person's latest choice wins
  without conflicting with their own write; one queued behind a write that
  failed is judged against what the person saw. A version conflict resends
  once over `current.version` when the patched columns did not change, else
  adopts `current`, fires `ravi:conflict` and announces "Alguém mudou esta
  linha"; without row reads (`current` has no values) nothing is resent and
  the status line offers "Reaplicar". Archive has no key: `not_found` after a
  retry counts as archived.
- `ravi-chart` reads `ravi.bases.charts.data` for its `chart` and draws a
  `<figure>` captioned with the chart name (and its description), an
  `<svg role="img" aria-label="<kind>: <name>">` ("Gráfico de barras", "Gráfico
  de linhas", "Gráfico de área", "Gráfico de pontos", "Gráfico de pizza",
  "Mapa de calor"; a `text` mark is one large number instead), a legend
  whenever there are two or more series, a `<title>` on every mark, a
  visually hidden `<table>` of every group (caption, one column per encoded
  channel, values formatted like the column), and "N grupos ocultos por
  terem menos de 5 registros." when groups were suppressed. Marks: bar
  (stacked by default, normalized with `stack: "normalize"`, grouped with
  `stack: null`, horizontal when x is the measure), line and area (a point
  per bucket; temporal buckets in time order), point (scatter when both axes
  are measures), arc (pie; donut with `innerRadius`), rect (heatmap, each
  cell labelled with its value). Series take the option's color on
  select/status columns, else a fixed series order. It re-reads every 60 s
  while the page is visible (and on becoming visible), redraws only when the
  data changed, re-reads when its `chart` attribute changes, shows load
  errors inline ("Tentar de novo" for `busy` and `invalid`) and, in
  captures, the neutral placeholder.
- `ravi-widget` renders the same record client-side and keeps the prerender
  when identical. `ravi-form` draws text, number, date, checkbox, select,
  status, multi_select, url, email and phone fields and the body (not person,
  ref, approval or agent), shows
  `fieldErrors` under each field through `aria-describedby` (focus on the
  first), and uses `submit-label` and `success`. While it saves, the submit
  button is `aria-disabled` (it keeps focus) and further submits are ignored;
  on success the form resets, `success` shows and is announced, and focus
  goes back to the button if it was lost.
- Widget code: after a card of a widget with `script` renders (each view row
  that uses the widget, and `ravi-widget`), the runtime imports the code once
  per sha256 per page (`import()` of a blob URL from the `text/plain` block)
  and calls `mount(card, ctx)` on the card's root element (the one with
  `data-ravi-row`). A returned object's `update(ctx)` runs when that card's
  record changes, `destroy()` when the card leaves (row gone, tag removed);
  anything else returned is ignored. `ctx` is frozen: `record` (`{ id, values
  }` by widget field), `fields`, `canvas(i = 0)` (the `ravi-canvas` by index
  in this card, or null), `locale`, `timeZone`, `mode` (`light`|`dark`),
  `theme(name)` (a CSS variable read on the card), `announce(text)` (the
  polite live region), `el` (`ravi.el`) and `onModeChange(fn)` (`data-theme`
  on `<html>` or the system setting; returns an unsubscribe). A re-render
  keeps the mounted card element and its canvases and swaps the template's
  part, so what the code drew stays. A throw in `mount`, `update`,
  `destroy` or a mode listener, a failed import, a module without `mount` or
  code missing from the page fires `ravi:error` with `kind: "widget_script"`
  and `widget` on that card, leaves the static card, and never touches other
  cards. Captures run no code. The table layout uses no widget, so no code.
- Announcements go through one polite live region. The status line, in a
  closed shadow root labelled for "esta página", shows only session expiry
  ("Continuar"), paused data and failed writes, `link` and `unsupported`
  errors ("Fechar"), never an approve button; other load errors stay inline
  in the tag ("Tentar de novo" for `busy` and `invalid`). Under
  `navigator.webdriver` (captures) a neutral placeholder replaces live data.

## Presentation and outdated

The kit answers `PagePresentation { v: 1, runtime: { version, sha256 } |
null, theme: { itemId, ref, version, hash } | null, themeSource?: "effective"
| "explicit" | "none", widgets: [{ itemId, ref, version }] }`; ship passes it
to finalize, which stores it on the artifact version (`console/pages/publish`).
`runtime` is the script inlined: the runtime when a file has tags, else the
theme-live script. `theme` is the Library theme injected, null for the default
theme or `none`. `themeSource` is how the ship chose it: the effective pointer
(`theme` null in the request), an explicit ref, or `none`; presentations
stored before it read as `effective`. A ship whose theme item or version
differs from the route's last publish warns `Theme changed since the last
publish of <route>: …`. `outdated` lists routes whose widgets have newer
versions, whose runtime is older, or whose theme is behind by its source:
`effective` when the effective theme's hash differs from the pinned one (a
theme set after a ship with none too: `pinned: null`); `explicit` when the
pinned item has a newer published version with another hash; `none` never.

## Library tools

Under `/api/cli/library`, no writes, `console.library` feature required:

| Route | Answers |
| --- | --- |
| `GET themes/default` | the default theme's `theme.json` and `fields.json` |
| `POST themes/check` | `{ ok, diagnostics, contrast, css }`; `contrast` and `css` from the draft when there are errors |
| `GET widgets/catalog?project=` | the catalog JSON and text, with the org's and project's widgets (at most 200, `script: true` and "(com código)" for widgets with code), in the effective theme's locale |
| `POST widgets/check` | `{ ok, diagnostics, compiled }`; `example.json` types checked |
| `POST widgets/preview` | `{ html, diagnostics }`: a script-free document of every variant in light and dark, from `data`, else `example.json`, else values invented from the types; theme `<ref>`, `default` or `none` (both the built-in), else the effective theme |
| `POST widgets/scaffold` | `widget.html`, `widget.json`, `example.json` for a slug; with `view`, built from the view described as the caller (schema only, never rows). With `project`, the view is looked for there; its `404 NOT_FOUND` names that project (`details.project`) and says `--project` picks another, and when the caller can describe the view in its own project it names that one (`details.viewProject`). A view the caller may not see still looks missing |

## Who publishes

`console/library`: scope admins publish and set theme pointers; developers
and agents propose; agents never publish or set a pointer. A widget version
with `widget.js` is published only by an org `owner` or `admin`, in org and
project scope alike (decision J4).
