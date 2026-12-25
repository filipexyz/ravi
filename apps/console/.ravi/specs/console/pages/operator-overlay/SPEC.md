---
id: console/pages/operator-overlay
title: "Ravi Pages Operator Overlay"
kind: feature
domain: console
capability: pages
feature: operator-overlay
tags:
  - ravi-pages
  - operator-ui
  - private-auth
  - cloudflare
owners:
  - ravi-console
status: draft
normative: true
---

# Ravi Pages Operator Overlay

## Intent

Ravi Pages SHOULD expose a compact operator overlay on hosted pages, similar to
Vercel's deployment toolbar, so authorized Ravi users can identify the live
page, current visibility, release/version context, comments, and jump to Console
management from the page itself.

The overlay MUST be invisible to ordinary visitors.

## Security Boundary

The Worker MUST NOT infer Console login from public traffic.

The overlay MAY render only when Console has already proven that the browser
holds a valid host-bound Pages session for the requested site and the current
Ravi policy allows that user to read the project/site. This applies to both
public and private Pages.

For public Pages, a normal visitor without a Pages session MUST continue using
the public edge-manifest hot path and MUST NOT receive operator metadata.

Because `console.ravi.bot` and hosted Pages origins do not share a first-party
cookie boundary, public Pages MUST NOT assume a user is "logged in" only because
the user has an active Console session. Public Pages need an operator bootstrap
that mints a host-bound Pages session.

The primary P0 operator bootstrap is Console-owned link rewriting: every
Console UI link that opens a hosted Page for an authenticated operator SHOULD
target `/api/pages/auth/start?returnTo=<public page URL>` instead of linking
directly to the public URL. The public URL remains the copy/share URL, but the
operator click first creates a host-bound Pages session and then returns to the
canonical Page URL.

The automatic P0 operator bootstrap applies to direct browser navigations for
public HTML Pages:

- if the request is a browser navigation for an HTML Page;
- and there is no valid host-bound Pages session;
- and the host has not recently completed an optional operator check;
- then the Worker MAY redirect to
  `/api/pages/auth/optional?returnTo=<public page URL>`.

The optional Console auth endpoint MUST NOT force login. It MUST:

- validate that `returnTo` is an active Ravi Pages target;
- create a normal claim code only when the browser already has a valid Console
  session and the user can read the target project/site;
- otherwise redirect back to the Page with a short-lived checked marker.

The Worker MUST consume the checked marker, set a short-lived host-bound
anti-loop cookie, strip the marker from the URL, and then serve the Page
normally without overlay.

The anti-loop cookie MUST NOT grant access and MUST NOT enable the overlay. It
only prevents repeated optional auth bounces for public visitors. The cookie
SHOULD be versioned or otherwise invalidatable so a broken or stale optional
auth attempt does not suppress the operator bootstrap for a logged-in user for
long periods.

If a browser presents a host-bound Pages session but the Console resolve path
serves a public HTML Page without toolbar metadata, the Worker SHOULD treat that
session as stale for operator overlay purposes, clear the host-bound Pages
session cookie, and restart optional operator auth unless the short-lived
anti-loop cookie is already present.

A secondary diagnostic/bootstrap path MAY be query opt-in:

- `?ravi_toolbar=1`
- `?_ravi_toolbar=1`

When either parameter is present on a hosted Page request and no valid Pages
session cookie is present, the Worker MUST redirect to Console Pages auth start
using the existing claim-code flow. The `returnTo` URL MUST strip the toolbar
bootstrap parameter before creating the claim code, so the user lands back on
the canonical Page URL.

When either parameter is present and a Pages session cookie is already present,
the Worker SHOULD redirect to the same URL with the toolbar bootstrap parameter
removed. The next request uses the host-bound session and can receive toolbar
metadata through Console resolve.

`ravi_toolbar=0`, `ravi_toolbar=false`, `_ravi_toolbar=0`, and
`_ravi_toolbar=false` MUST NOT trigger the bootstrap.

For private Pages, the existing private auth flow remains the proof mechanism:
WorkOS login -> Console claim code -> host-bound Pages session -> Console
resolve.

Console cookies from `console.ravi.bot` MUST NOT be assumed to be readable or
usable inside `*.ravi.page`. If a future automatic public-page toolbar login is
implemented, it MUST use a top-level or otherwise browser-compatible claim flow
that does not expose bearer/session material to the page URL.

## Rendering Contract

The Console resolve response MAY include:

```json
{
  "toolbar": {
    "enabled": true,
    "host": "project-org.ravi.page",
    "path": "/",
    "effectiveVisibility": "public",
    "siteId": "...",
    "projectId": "...",
    "routeId": "...",
    "releaseId": "...",
    "releaseNumber": 12,
    "artifactId": "...",
    "artifactVersionId": "...",
    "artifactVersionNumber": 3
  }
}
```

The Worker MAY inject a small first-party HTML overlay only when
`toolbar.enabled=true` and the served object is HTML.

The visible overlay MUST optimize for low visual weight:

- the primary control SHOULD be a small fixed one-line bar, not a large card,
  pinned to the top edge of the viewport (see Top Bar);
- `Ravi Page` and the current visibility control SHOULD sit together in that
  primary bar;
- route path MUST NOT be shown as a primary visible row;
- release/version metadata MAY appear as a compact secondary line;
- comments SHOULD be visible as in-page annotations/pins without opening the
  overlay menu.

Injected responses MUST:

- use `Cache-Control: no-store`;
- include `Vary: Cookie`;
- remove stale `Content-Length`;
- avoid external assets;
- avoid raw session tokens, claim codes, WorkOS tokens, R2 keys, or private file
  contents;
- link to Console for management actions.

## Top Bar

The primary overlay surface MUST be a thin, opaque, full-width bar fixed to the
top edge of the viewport (`position: fixed`, maximum `z-index`). It MUST stay
visible while the Page scrolls and MUST NOT hide itself on scroll. It only gets
out of the way when the operator explicitly minimizes it.

Layout:

- The bar height SHOULD follow the pointer type, not only the width: 36px with
  a fine pointer at 600px and wider, 44px otherwise, plus
  `env(safe-area-inset-top)`. Safe-area insets MUST also pad the left and right
  edges. Offsets MUST use the measured bar height.
- The left group shows the brand (R mark plus `Ravi Page` text) and the
  visibility pill: a state dot plus a native `<select>` with the full PT-BR
  labels `Pública`, `Com senha`, `Protegida` and `Privada`. Option values MUST
  stay `public`, `password`, `protected_link` and `private`.
- The pill MUST show the full visibility label at 360px and wider. When space is
  short the brand text is dropped first; the R mark keeps the `Ravi Page`
  accessible name.
- The right group shows the comment-count chip, the primary `Comentar` action,
  a release chip (`r12 · v3`, wide screens only), a `Console` link (wide screens
  only), a `⋯` menu button and a minimize button.
- The comment-count chip steps through threads, scrolling each into view and
  opening it. When comments fail to load it MUST show `!` plus an error, never a
  disabled `0`.
- `Comentar` MUST be visibly the primary action (filled), distinct from the
  count chip, and expose `aria-pressed` while selecting. Its text label shows
  from 600px; phones show the icon only.
- Nothing in the bar may overflow horizontally down to 320px wide. The bar
  steps down progressively, one step at a time and only while the line still
  overflows (brand text, release/Console, count label, compact spacing, short
  visibility labels), and MUST NEVER hide the menu or minimize buttons. Short
  visibility labels therefore only appear on the narrowest phones (about 340px
  and below, depending on the labels and the comment count). As a last resort,
  when the line still overflows after every other step (for example 320px with a
  three-digit comment count), the comment-count chip MAY be hidden; pins stay
  visible.
- The bar and every operator element outside the shadow root are laid out
  left-to-right on right-to-left Pages (`html dir="rtl"`) too, so the step-down
  and the menu/minimize guarantees hold there.
- Hover styles apply only under `(hover: hover)`. Every control MUST have a
  visible `:focus-visible` ring. Text inputs are at least 16px on coarse
  pointers. `prefers-reduced-motion` disables transitions.

Menu:

- The `⋯` button opens the secondary menu: a popover under the bar on desktop,
  a full-width sheet with a dimmed backdrop on phones (pins sit below the
  backdrop). It lists the host and a `Release r12 · versão 3 · 3 comentários`
  summary, `Proteger com senha…` (or `Trocar senha…` when the route already uses
  a password) opening the inline password form, `Ocultar marcadores` /
  `Mostrar marcadores`, `Recarregar comentários`, `Abrir no Console` and
  `Ocultar barra`.
- The button MUST expose `aria-haspopup`, `aria-expanded` and `aria-controls`.
  Opening from the keyboard focuses the first item, Escape closes and returns
  focus to the button, and an outside click closes.

Status and errors:

- Results and errors MUST be visible where the operator is looking: a single
  status line inside the bar on wide screens (`role=status`,
  `aria-live=polite`) and a wrapping toast hanging under the bar on phones (or
  whenever the line does not fit). Status copy MUST NOT be truncated on phones.
  When an error with a raw code does not fit the bar line, the line first drops
  the code (kept in the tooltip) before falling back to the toast.
- Success messages clear after about 2.6s or on the next action; errors stay
  about 7s; a toast can be dismissed by tapping it.
- Errors are mapped to plain PT-BR with the raw code secondary: network failures
  (a rejected request, not any script error) read `Falha de rede`,
  401/403/forbidden read `Sem permissão`, other failures read
  `Não foi possível <ação> (<code>)`.
- A visibility change reports `Página agora pública` / `privada` /
  `com senha` / `protegida`, plus `nova release rN` when Console returns a new
  release number.
- Validation errors in the composer, the reply box and the password form render
  on their own line under the field; the password field also gets
  `aria-invalid=true` while its validation error shows.

Page offset (push, not overlay):

- While the bar is expanded the overlay MUST push the Page down instead of
  covering it: an injected `<style data-ravi-operator-ui="offset">` adds the bar
  height to `html` `margin-top` and to the Page's own `scroll-padding-top`.
- Page chrome that would otherwise sit under the bar MUST move below it:
  `position: fixed` and viewport-level `position: sticky` elements whose
  computed top is above the bar bottom, chrome stacked under an already moved
  header (subnavs, sidebars), and `position: absolute` headers whose containing
  block is the initial containing block. Moved elements get an inline
  `top: <original + bar height>px !important`. Small top controls (logos, menu
  buttons, theme toggles) count as chrome too: the rows inside the bar are
  probed about every 40px including both edges.
- Fixed elements laid out against an ancestor (transform, filter, perspective,
  `will-change`, containment) move with the Page and MUST NOT be moved again.
- Full-height layers stay where they are unless their bottom is anchored (they
  shrink) or they are narrow side rails. Moved side rails and tall sticky
  sidebars that would end below the screen get a restorable
  `max-height: calc(100dvh - <new top>px)` so their last items stay reachable.
- The overlay MUST NOT move sticky elements inside their own scroll container,
  bottom-anchored elements (bottom navs, chat launchers, cookie banners) or
  operator UI. `<body>` counts as a sticky element's own scroll container when
  `<html>` sets a non-visible overflow itself (for example
  `html,body{overflow-x:hidden}`, or a locked `html` with a scrolling `body`):
  body then keeps its own overflow, already starts below the bar, and its sticky
  header MUST be left at its own top. Detection MUST use point probes
  (`elementsFromPoint`) and ancestor walks, never full-DOM computed-style sweeps.
- Original inline values are restored on minimize and print only when the Page
  has not changed them since (an element left with an empty `style` attribute
  loses it). When Page script rewrites a moved element's top (hide-on-scroll
  headers) the offset is re-applied relative to the new value, on every rewrite,
  including continuous scroll-driven rewrites.
- When a moved element's classes, inline position or an ancestor's classes
  change (class-based hide-on-scroll, affix navbars), the overlay takes its own
  top off, re-reads the Page's position and top, and either moves it again
  relative to the new value or leaves it restored when it is no longer pinned.
  Each moved element is re-evaluated at most once per observer batch, and class
  rewrites that leave the value unchanged (`classList.add` of a class that is
  already there, often on every scroll event) are ignored.
- The Page's top MUST be read as the value the Page asks for, not as an
  animation frame: when `top` is transitioning (`transition: all` navbars with a
  `.scrolled` class, hide-on-scroll headers with `transition: top`, including
  the transition that starts when the overlay takes its own value off), the
  overlay uses the transition's end value, or holds transitions off while it
  reads the Page's top and writes its own when that end value cannot be read.
  Offsets never compound, and the Page's own transitions keep animating toward
  the moved position. A transition that only the offset itself would start (a
  header sliding down on load) is held off, so moved chrome lands at once and
  chrome stacked under it is found in the same scan. Only `top` is held off:
  the Page's other transitions on moved chrome (a background or shadow fading
  on scroll) keep running. While a keyframe animation drives `top`, the element
  is not moved (an `!important` value would freeze one frame); it is moved once
  the animation ends.
- Entrance animations and delayed reveals change no DOM, so a rescan also runs
  when a Page animation, or a Page transition of `top`, `transform`, `opacity`,
  `visibility` or size, ends.
- Chrome pinned at the top edge is re-read on every full rescan, so headers
  hidden through data attributes or CSS variables (which the observer does not
  watch) hide once scrolling settles. Re-reads (on rescans and on ancestor class
  changes) are bounded to moved elements that are fixed, absolute, sticky and
  in the top band, or whose position changed; sticky table headers and section
  titles scrolled away are re-read when they stick again, so the cost of a scroll
  stop or an `html` class flip does not grow with the number of sticky headers
  ever passed.
- Only a Page that puts its own value back synchronously (many rounds inside a
  single task) is left alone, and only for a few seconds.
- Moved chrome is rescanned on load, on width changes, after scrolling settles
  and from a throttled, backing-off `MutationObserver`. The scan after scrolling
  skips the dense in-bar probe rows (small fixed controls do not move on
  scroll), which keeps it cheap on very large Pages.
- A moved element that leaves the document gets its original inline values back,
  so a node re-inserted later (keep-alive views, portals) carries no stale
  offset.
- App shells whose root cannot scroll and whose `html` height equals the
  viewport also get `height: calc(100% - <bar>px)` so their bottom edge is not
  cut off.
- Viewport-sized layouts (`100vh`/`100dvh` bodies and app containers, often with
  a locked root) MUST NOT lose their bottom strip either: when the whole
  document ends up just the bar height taller than the viewport, the explicit
  viewport-tall boxes that end at that edge are shrunk top-down with restorable
  inline heights that follow the viewport (`min-height` only for
  `min-height: 100vh` layouts; content-sized boxes are left alone). The
  overrides are dropped on minimize, print, or once the document outgrows the
  viewport.
- Printing MUST remove every offset and moved top (`beforeprint` /
  `afterprint`), with `@media print` hiding all operator UI as a fallback.

Minimize:

- The minimize button removes every offset and moved top while keeping the
  visible content steady, and leaves a small handle on the top edge placed away
  from Page links, buttons and inputs.
- Restoring re-applies every offset. The minimized state is remembered per tab
  in `sessionStorage`; the overlay MUST keep working when storage throws.
- Entering and leaving selection mode, minimize and restore are announced
  through a visually hidden live region.

Selection mode:

- `Comentar` turns the whole bar into a blue selection strip reading
  `Clique no item que você quer comentar` (fine pointer, with an `Esc` hint) or
  `Toque no item para comentar` (touch), with a `Cancelar` button that receives
  focus. The cursor is a crosshair on desktop.
- Mouse hover highlights the candidate element; on touch the highlight appears
  on pointerdown. The highlight stays on the picked element while the composer
  is open.
- Selection listens in the window capture phase so Page handlers (links,
  buttons, analytics) do not fire for the selecting click; operator UI is
  ignored. On touch, every element gets `cursor: pointer` while selecting so
  iOS Safari delivers the click on non-interactive elements.
- Escape closes one layer per press: menu, then selection, then composer, then
  thread (focus returns to the pin when focus was inside the thread). Escape
  pressed during an IME composition only cancels the composition.

Composer, threads and pins:

- Every element injected outside the shadow root MUST carry
  `data-ravi-operator-ui` and an isolated `all: initial` base so Page CSS cannot
  leak in.
- The composer is at most `min(320px, 100vw - 16px)` wide, shows a short
  context line for the target (its rendered text, so block children stay
  separated), autosizes, submits on Ctrl/Cmd+Enter, prefers the
  space above the target, then below it, and always stays below the bar, below
  any moved Page header and inside the viewport, its buttons included. When it
  opens and fits neither above nor below while the target and the card fit
  together, the Page scrolls the target up under the bar first.
- On wide screens the thread bubble sits beside its pin with an arrow. On phones
  it is full width and prefers the space above the pin so the commented element
  stays visible. The commented element is outlined while its thread is open.
- Pins have at least a 32px hit area on touch, stay inside the viewport
  horizontally and below the bar, and re-layout on width changes, load and
  content shifts. Height-only resizes (on-screen keyboards) MUST NOT move open
  cards.
- Stored target rectangles are independent of the bar height.

Copy and script:

- All visible overlay copy is PT-BR.
- The injected script MUST stay pure ASCII (non-ASCII copy is written as
  escapes, including in the embedded data) and MUST NOT contain backticks or
  `${` sequences.

## Mutations

The overlay MAY deep-link to Console actions such as visibility settings,
release history, rollback, or route/site management.

The `Console` link opens `/p/<project>/pages/<host>`, the Console Pages list
(filtered to that host when it is an older one). The list also accepts `?path=<route path>` and then opens
that page's own screen, so the link MAY carry the viewed path.

P0 MAY expose a compact route visibility control directly inside the overlay.
That control MUST:

- mutate the active route being viewed, not arbitrary hidden routes;
- call a reserved Worker endpoint only as a same-host transport for the
  host-bound `__Host-ravi_page_session` cookie;
- forward the request to an authenticated Console internal API using the
  Pages control token;
- re-check the Pages session, organization/project membership, and write
  permission in Console before changing anything;
- create and activate a new `page_site_release` copied from the previous active
  release with only the target route visibility changed;
- rewrite the active edge manifest after activation;
- emit audit through the release activation and visibility update metadata.

The Worker MUST NOT directly mutate storage, database state, or visibility
policy. All writes MUST stay behind Console APIs that re-check Ravi
authorization and emit audit events.

The P0 control is route-scoped but SHOULD be presented as a single compact
visibility state beside the `Ravi Page` label. If the site default visibility
restricts the effective route visibility, the widget SHOULD show the effective
result after the update and Console SHOULD retain the deeper site/global
visibility controls for broader changes.

## Release History

The overlay menu exposes `Histórico de releases`; the release chip opens the
same view. It lists the site's most recent releases (newest first, up to 30),
marks the live one, shows who created each release (the user's display name,
marked "(CLI)" when it came from the CLI, or "automática" for system actors),
and for each release offers:

- `Mudanças`: what changed against the release it was created from
  (`previousReleaseId`): routes added, removed or changed (content version,
  visibility, entrypoint, priority) and, per route, files added, removed or
  changed by sha256 and size. Byte-identical files and routes are not reported.
  The route being viewed is listed first.
- A line diff for one text file (HTML, CSS, JS, JSON, SVG, Markdown and other
  text types up to 512 KB per side), read from stored artifact bytes in Console.
  Binary and larger files list only the change. Large rewrites report that they
  are too big to show instead of spending unbounded CPU.
- `Restaurar` on any non-live release with routes that did not fail: an inline
  confirmation that first shows what changes on the live site (the comparison
  from the live release to the chosen one), then re-activates that existing
  release. Restore MUST NOT create new artifact versions or rewrite files; it
  goes through the same release activation as the Console API (publish role,
  project write access, unread-comment gate, password policies, edge manifest
  rewrite, `page_site_release.activated` audit). The previously live release
  stays in history and can be restored the same way. On success the Page reloads.

Transport follows the other overlay mutations: the bar calls the reserved
Worker endpoint `operator/releases`, which forwards `action`, release ids, the
file and route to the Console internal API `/api/internal/pages/operator/releases`
with the Pages control token. Console re-checks the Pages session for the host,
resolves the site from the host (never from the request body), requires project
read access for `list`, `compare` and `file_diff`, and only accepts UUID release
ids. The Worker never reads release data or storage itself.

Every reserved operator endpoint (`operator/visibility`, `operator/password`,
`operator/comments`, `operator/releases`) MUST reject requests whose `Origin`
is not the Page's own origin (or, without `Origin`, whose `Sec-Fetch-Site` is
not `same-origin`/`none`) with 403 before reading the Pages session. Sibling
hosts under `ravi.page` are same-site, so `SameSite=Lax` alone does not stop a
cross-host form or `text/plain` POST from carrying the session cookie.

## Comments

The operator overlay MAY expose route comments so authorized Ravi users can
review feedback in-place and add a comment against the current Page.

P0 comments MUST:

- render only when the overlay itself is authorized;
- be scoped to the active site and requested route path;
- store the site, project, organization, route, release, artifact version, user,
  body, and sanitized DOM target metadata in Console;
- allow any user with current Pages read access to list and create comments;
- allow authorized users to reply to an existing open comment on the same
  site/path;
- allow users with current Pages write access to soft-delete an existing open
  comment on the same site/path;
- keep comment writes behind Console APIs that re-check the host-bound Pages
  session and project access;
- use a reserved same-host Worker endpoint only to transport the HttpOnly Pages
  session cookie to Console;
- avoid putting raw Pages sessions, claim codes, WorkOS tokens, R2 keys, or
  private file contents in the browser payload;
- emit audit metadata for comment creation.

P0 target metadata SHOULD be small and descriptive:

- element tag name;
- generated CSS selector/path when available;
- short selected text or element text snippet;
- viewport-independent document rectangle when available.

The overlay SHOULD make existing comments visible on the Page without requiring
the menu to be expanded. P0 MAY render compact pins near the captured DOM target
and reveal the full discussion on click/hover.

Comments SHOULD behave like discussion threads, not isolated controls. Multiple
comments for the same target SHOULD stack behind one visible pin with a count,
and opening that pin SHOULD show a chronological vertical thread with messages,
author context, a compact trash-icon delete affordance per message, and a
single reply composer pinned to the bottom of the thread.

Delete confirmation MUST be inline in the opened thread. The overlay MUST NOT
use blocking browser dialogs such as `window.confirm` for comment deletion.

When a comment bubble opens from a pin, it SHOULD remain visually attached to
that pin and clamped inside the browser viewport. The bubble SHOULD show the
comment content and author context only; internal target metadata such as
generated selectors, tag names, or `main > section` paths SHOULD NOT be rendered
as visible user-facing copy. Users MUST be able to close an opened bubble by
clicking the same pin again, clicking outside it, or pressing Escape.

The overlay SHOULD make selection mode obvious: while selecting, pointer hover
highlights the candidate element, a click captures the target, and the comment
composer opens near the captured element before submit. The composer SHOULD NOT
force the user back into the overlay menu to write the comment.

Comments are operational annotations, not release mutations. Creating a comment
MUST NOT create a new Page release or rewrite the edge manifest.

Comment replies and deletes are also operational annotations. Replies SHOULD be
stored as comment records linked to the parent comment and rendered as messages
inside the same target thread. Deleting a comment MUST be a soft delete that
hides the comment from the route overlay, preserves audit/history, and does not
mutate the served Page release or edge manifest.

### Comment events

Every created comment or reply MUST also become one Agent Inbox item
`page.comment.created` (category `pages`, severity `info`, sensitivity
`customer_data`), so the Ravi session that published the route can wake on it.

- The item MUST target only the local installation that uploaded the commented
  artifact version (`targetType: local_installation`). CLI publish records that
  installation as `artifact_versions.source_json.localInstallationId`.
- Nothing is emitted when the version has no recorded installation (Console
  uploads, versions published before this contract), or when the installation
  is not active, is revoked, is outside the site organization, or its user is
  not an active org member who can read the project.
- Payload: `{ pageId, siteId, orgId, projectId, host, path, routeId,
  routePath, releaseId, commentId, parentId, body, url, author: { id,
  displayName }, target: { tag?, selector?, text? } }`. `pageId` is the site id.
  `url` is `https://<host><path>`; links hold `{ label: "Page", url }`.
- `dedupeKey` is `page:comment:<orgId>:<commentId>:created:<installationId>`.
- Emission is best effort after the comment is saved: a failure is logged and
  MUST NOT fail the comment request. The session name of the publisher never
  reaches Console; the OSS side binds the route to its session locally.

## Acceptance Criteria

- Public visitors do not see operator UI or operator metadata.
- Public browser navigations for HTML Pages may receive at most one optional
  operator auth bounce per anti-loop window.
- Public visitors who are not logged in to Console return to the canonical Page
  URL and see the normal public Page.
- Logged-in users with Pages read permission can direct-open a public Page and
  receive the operator overlay without manually adding a query parameter.
- Public operator links with `?ravi_toolbar=1` bootstrap through Console auth,
  return to the canonical Page URL, and then render the overlay when the user is
  authorized.
- Authorized users with a valid Pages session see a compact overlay on public
  and private HTML Pages.
- The compact overlay does not show the route path as a visible primary row.
- The overlay is a thin bar fixed to the top edge that stays visible while
  scrolling, pushes the Page down, and moves the Page's own pinned top chrome
  below it instead of covering it.
- Minimizing the bar removes every offset without moving the visible content
  and leaves a small handle that restores it; the state survives reloads in the
  same tab.
- The bar fits without horizontal overflow from 320px wide, keeps the full
  visibility label from 360px, and shows status and errors in PT-BR where the
  operator can see them on desktop and on phones.
- Authorized users with write access can change the active route visibility
  from the overlay header without opening Console.
- Changing visibility from the overlay creates a new active release, updates
  the edge manifest, and keeps release history/rollback intact.
- Authorized users with read access see route comment annotations on the Page
  without expanding the overlay menu.
- Multiple comments for the same target stack behind one pin and open as a
  chronological thread, not as overlapping pins or separate floating controls.
- Opened comment bubbles stay attached to their pin, remain inside the viewport,
  hide internal target metadata, and can be closed without reloading.
- Authorized users with read access can select a page element and create a
  comment tied to the current site/path/release/element target from a composer
  positioned near the selected element.
- Authorized users with read access can reply from a persistent composer at the
  bottom of the opened thread.
- Authorized users with write access can delete an existing message from the
  opened thread through a trash icon with inline confirmation.
- Comment creation, reply, and delete do not change the served Page release.
- Authorized users with read access can open the release history from the
  overlay and see, per release, which routes and files changed and the line diff
  of a changed text file.
- Authorized users with publish permission can restore an earlier release from
  the overlay after seeing what changes on the live site; the restore re-activates
  that release without new uploads and keeps the replaced release restorable.
- Static JS/CSS/image assets are not rewritten for the overlay.
- Public anonymous HTML remains cacheable through the normal edge path.
- Operator HTML responses are not shared through public cache.
- Console remains the source of truth for all edits.
