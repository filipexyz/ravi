---
id: console/pages/operator-overlay/checks
title: "Ravi Pages Operator Overlay Checks"
kind: checks
domain: console
capability: pages
feature: operator-overlay
owners:
  - ravi-console
status: draft
---

# Checks

- Overlay metadata is returned only after a valid Pages session is authorized
  for the target site/project.
- Public requests without a Pages session stay on the edge-manifest hot path and
  do not call Console only to discover login state.
- Console UI links that open hosted Pages for authenticated operators use
  `/api/pages/auth/start?returnTo=<public page URL>` so operators do not need to
  manually add a toolbar query parameter.
- Copy/share URL controls still copy the canonical hosted Page URL, not the
  Console auth bootstrap URL.
- Direct browser navigations for public HTML Pages without a Pages session may
  redirect to `/api/pages/auth/optional`; this endpoint must not force login.
- Optional operator auth creates a normal Pages claim only for an already
  logged-in Console user with current read access.
- Anonymous or unauthorized optional operator auth returns to the Page with a
  checked marker; the Worker consumes that marker, sets a host-bound anti-loop
  cookie, strips the URL, and serves the public Page without overlay.
- The anti-loop cookie is short-lived, versioned or otherwise invalidatable, is
  not accepted as a Pages session, and never enables the overlay.
- A stale host-bound Pages session on a public HTML Page does not suppress the
  operator bootstrap indefinitely; the Worker clears it and restarts optional
  auth unless the anti-loop cookie is already present.
- The overlay visibility control posts only to a reserved `/_ravi/` Worker
  endpoint on the same host so the HttpOnly Pages session cookie remains
  unreadable to JavaScript.
- The reserved Worker endpoint forwards the mutation to Console with the Pages
  control token and never writes database/storage state itself.
- Console rejects visibility updates without a valid Pages session and current
  project write access.
- A successful overlay visibility update creates a new active release copied
  from the previous release with only the target route visibility changed, then
  rewrites the edge manifest.
- Public requests with `?ravi_toolbar=1` or `?_ravi_toolbar=1` and no Pages
  session redirect to Console Pages auth start, with `returnTo` stripped of the
  bootstrap parameter.
- Public requests with a Pages session and a toolbar bootstrap parameter
  redirect once to the canonical URL without the bootstrap parameter.
- `ravi_toolbar=0` and `ravi_toolbar=false` do not start the operator bootstrap.
- Public HTML requests with a valid Pages session fall back to Console resolve
  so permission and toolbar metadata are current.
- Injected overlay HTML is first-party, compact, and contains no bearer tokens,
  claim codes, raw Pages session cookies, WorkOS tokens, R2 keys, or private file
  bodies.
- The compact overlay primary bar shows `Ravi Page` with a single-line
  visibility control/state; route path is not rendered as a visible primary row.
- The primary bar is opaque, full width and fixed to the top edge: 36px with a
  fine pointer from 600px wide, 44px on touch and phones, plus the top safe-area
  inset. It stays visible while scrolling and never hides on scroll.
- The visibility pill uses the PT-BR labels `Pública`, `Com senha`, `Protegida`
  and `Privada` with unchanged option values, and shows the full label at 360px
  and wider; the brand text drops first when space is short.
- From 320px to desktop widths the bar never overflows horizontally and the menu
  and minimize buttons stay inside it; step-down steps apply only while the line
  still overflows, and the comment-count chip is the last thing hidden.
- On a Page with `html dir="rtl"` the bar, menu and composer are laid out
  left-to-right and the menu and minimize buttons stay inside the viewport at
  320px and 360px.
- `Comentar` is the filled primary action with `aria-pressed` while selecting;
  the comment-count chip steps through threads and shows `!` with an error
  when comments fail to load.
- The `⋯` button exposes `aria-haspopup`, `aria-expanded` and `aria-controls`;
  the menu is a popover on desktop and a sheet with a backdrop on phones, opens
  from the keyboard on its first item, and closes on Escape (focus back to the
  button) or an outside click.
- Status is a single in-bar line on desktop and a wrapping toast under the bar
  on phones; successes clear after about 2.6s, errors stay about 7s, and errors
  read `Falha de rede` (only for a rejected request), `Sem permissão` or
  `Não foi possível <ação> (<code>)`. When a full error does not fit the in-bar
  line, the line first drops the raw code into its tooltip and only floats as a
  toast when even that does not fit.
- While expanded the overlay adds the bar height to `html` `margin-top` and
  `scroll-padding-top` through `<style data-ravi-operator-ui="offset">`.
- Fixed and viewport-level sticky headers under the bar, chrome stacked under a
  moved header, and absolute headers on the initial containing block move below
  the bar; sticky elements inside their own scroll container and
  bottom-anchored elements do not move.
- A sticky header whose scroll container is `<body>` (`html,body{overflow-x:
  hidden}`, or `html{overflow:hidden}` with a scrolling `body`) is not moved: it
  sits right under the bar with no inline top, does not cover the content below
  it, and stays there after minimize and restore.
- Small fixed controls at the top edge (logos, hamburger buttons, corner
  toggles) move below the bar and stay clickable at desktop and phone widths:
  the in-bar rows are probed about every 40px, both edges included, on load,
  width changes and mutations.
- A fixed header inside a transformed (or filtered, contained) ancestor is not
  moved a second time.
- Tall sticky sidebars and narrow full-height fixed rails that move get a
  restorable `max-height`, so their last link stays reachable.
- Moved elements get an inline `top: ... !important`; the original inline value
  is restored on minimize and print unless the Page changed it (no empty
  `style` attribute is left behind), and hide-on-scroll headers are re-offset
  after every Page rewrite of their top, also during continuous smooth scrolling
  (about 60 rewrites per second).
- Class-based hide-on-scroll headers still hide (`.hide{top:-64px}` ends under
  the bar), and an affix navbar that loses its fixed class returns to the flow
  with no leftover inline top and no overlap with the next element.
- Hide-on-scroll headers driven by a data attribute or a CSS variable hide once
  scrolling settles.
- Moved headers with a CSS transition (`transition: all` plus a `.scrolled`
  class, `transition: top` plus a hide class, inline `style.top` rewrites) end
  exactly at the bar bottom when shown and at their own top plus the bar height
  when hidden, after real wheel gestures and step scrolling, on desktop and
  phones (also without `Element.getAnimations`). The Page's own transitions keep
  animating (a fixed nav with `transition: background-color 1s` and a
  `.scrolled` class is still mid-fade 100-300ms after a scroll), no transition
  override is left inline, and a subnav stacked under a transitioning header
  moves below it from load on.
- Headers revealed by an entrance animation (`fadeInDown` from
  `translateY(-100%)`, with or without delay), a `@keyframes` on `top`, or a
  delayed transform transition end at the bar bottom within about a second of
  the animation ending, with no scroll, and their menu button is hit-testable.
  A toast animating `top` is never frozen mid-animation.
- A report with 12 tables of sticky `th` scrolled through once keeps each scroll
  stop and each `html` class flip under a long task (well below 50ms on desktop).
- `classList` rewrites that leave the class value unchanged do not re-evaluate
  moved chrome, and each moved element is re-evaluated at most once per
  observer batch.
- A moved element removed from the document gets its original inline values
  back.
- A Page observer that reverts the moved top synchronously does not hang the
  Page: the overlay backs off for a few seconds.
- Headers inserted after load are moved by the throttled `MutationObserver`
  rescan; constantly mutating Pages back the rescan off.
- App shells that cannot scroll at the root keep their bottom edge visible,
  including `body{height:100vh;overflow:hidden}` and `#app{height:100vh}`
  layouts (also ones mounted after load): the footer input and its button stay
  on screen at desktop and phone sizes. `min-height: 100vh` pages only get their
  minimum lowered; long documents get no height overrides. The overlay's own
  probe writes never schedule another rescan: an idle Page sees no style
  mutations from the overlay, also without `computedStyleMap`.
- Printing removes every offset; `@media print` hides all operator UI.
- Minimizing removes every offset without moving the visible content, leaves a
  top-edge handle placed away from Page links, buttons and inputs, is announced
  through a live region, and is remembered per tab in `sessionStorage` (the bar
  still works when storage throws).
- Selection mode turns the bar blue with `Clique no item que você quer comentar`
  or `Toque no item para comentar` and a focused `Cancelar`; it listens in the
  window capture phase so Page click handlers and links do not fire.
- Escape closes one layer per press: menu, selection, composer, thread; Escape
  during an IME composition closes nothing.
- The composer context line uses the target's rendered text (`Em "Novos
  clientes 37"`, not `clientes37`).
- The composer stays below the bar and any moved Page header, inside the
  viewport with its `Comentar`/`Cancelar` buttons visible (also at 390x664,
  360x640 and 320x568 with long target text), at most
  `min(320px, 100vw - 16px)` wide, and submits on Ctrl/Cmd+Enter.
- Pins keep `.ravi-pages-comment-pin`, have a 32px touch hit area and stay below
  the bar; stored target rectangles do not include the bar height.
- Every element injected outside the shadow root carries
  `data-ravi-operator-ui`.
- The emitted toolbar script is pure ASCII and contains no backticks or `${`.
- Injected overlay responses use `Cache-Control: no-store`, `Vary: Cookie`, and
  no stale `Content-Length`.
- Assets under `/_ravi/assets/**` and non-HTML files are not rewritten for the
  overlay.
- Overlay actions link back to Console; write operations remain Console API
  mutations with audit and authorization checks.
- Overlay comments are listed only after Console re-checks a valid Pages session
  and current project read access.
- Overlay comment creation posts only to a reserved same-host `/_ravi/`
  endpoint so JavaScript never reads the HttpOnly Pages session cookie.
- The reserved comment endpoint forwards to Console with the Pages control token
  and never writes database state from the Worker.
- Console stores comments with site, project, organization, route, release,
  artifact version, author, body, and sanitized DOM target metadata.
- Console stores replies as comment records linked to an existing open comment
  on the same site/path.
- Console soft-deletes comments only after re-checking a valid Pages session and
  current project write access.
- Comment delete accepts the UUID-shaped comment ids returned by the list API
  without pinning validation to one UUID version.
- Existing route comments render as compact in-page annotations/pins without the
  operator menu being expanded.
- Multiple comments for the same target stack behind one pin with a count and
  open as one chronological thread.
- Opened comment bubbles are anchored next to their pin, are clamped into the
  viewport, do not show selector/tag target metadata, and close on same-pin
  click, outside click, or Escape.
- Opened comment threads include a single reply composer at the bottom and
  compact per-message trash-icon delete controls.
- Comment deletion uses inline confirmation inside the opened thread and never
  uses a blocking browser confirmation dialog.
- Reply posts inline and confirmed delete removes the message from the overlay
  after reload.
- Selecting a page element opens the comment composer near the selected element
  instead of only inside the operator menu.
- Comment creation, reply, and delete emit audit metadata and do not create a
  Page release or rewrite the edge manifest.
- Page detail/read APIs expose route comments and unread counts so agents can
  proactively include comments in responses.
- Comment read receipts are scoped to `site + path + user`; they advance only
  through an explicit read action.
- Publishing a route with unread open comments from other users is blocked until
  the actor reads those comments.
- Public visitors and invalid Pages sessions cannot list, create, reply to, or
  delete comments.
- The overlay menu and the release chip open `Histórico de releases`, listing
  the site's latest releases with the live one marked and each release's author
  (display name, "(CLI)" for CLI publishes, "automática" for system actors).
- `Mudanças` compares a release with the one it was created from and lists only
  routes and files whose bytes, visibility, entrypoint or priority differ.
- Text files up to 512 KB per side open a line diff with old/new line numbers;
  binary or larger files are listed without a diff.
- `Restaurar` shows what changes on the live site before confirming, re-activates
  the existing release through release activation (publish role, write access,
  unread-comment gate, password policies, audit, edge manifest) and reloads.
- Restore failures (unread comments, missing permission, release not ready) show
  in PT-BR inside the release row.
- The Worker `operator/releases` endpoint only forwards allowed actions with the
  Pages session to Console; requests without a session get 401 and unknown
  actions get 400.
- Console resolves the site from the host, re-checks the Pages session and
  project access, and rejects non-UUID release ids.
- Operator endpoints answer 403 to cross-origin or same-site-but-cross-host
  requests (for example from another `*.ravi.page` host) before forwarding.
- A new comment or reply records one `page.comment.created` inbox item targeted
  at the installation in the commented version's `source_json.localInstallationId`,
  with site, path, route path, body, author and Page URL in the payload.
- No item is recorded when the version has no installation, or the installation
  is revoked, inactive, in another organization, or its user lost project read.
- An inbox failure leaves the comment created and the request successful.
