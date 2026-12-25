---
id: console/widgets
mode: why
---

# Why widgets and themes look like this

Until 2026-10-16 every data page was hand-written HTML plus a copied client:
each agent picked its own colors, drew status as a colored dot, and wrote the
same order card again on every page. Luís asked for org widgets over Bases.
The study "Widgets da org sobre o Bases" (doc rev 131) was decided on
2026-10-16: W1 to W12 as recommended, the kind named `theme`, and E1 in the
page.

## A declarative template, not code (W1, W2)

A widget is a closed catalog of `ravi-*` pieces with typed fields, compiled
and validated at publish. Nothing in it runs: there is no script, no
`style`, no `class`, no ARIA written by hand. That is what lets an agent
reuse a widget without reading its code, lets a person review a change as a
diff of markup, and lets the renderer own escaping, URLs and accessibility.
Code widgets stay out until there is an isolated surface for them.

## In the page, light DOM (W3, E1)

Widgets render as ordinary elements in the page's own document, with
`@layer` so page CSS still wins. Page Chat, the operator bar and
`ravi pages read` read the same tree people see. Shadow DOM is used only for
the runtime's status line, which must not be styled away.

## Tokens with public names (W5)

The theme is W3C Design Tokens because people already export them from
design tools, and the variables are the MCP Apps host names so a page or a
widget written for one host reads well in another. Values are parsed and
rewritten rather than copied, so a theme can never inject CSS; system fonts
only in v1 (no font loading, no tracking); the logo goes through `<img>` only,
so even a missed SVG feature cannot run.

## Contrast refused, not warned

A theme reaches every page of the organization at once. A low-contrast
palette would break every page for people with low vision, so a failing pair
in either mode refuses the publish, and a ratio is never rounded up.

## Pinned versions, live theme only where it is safe (W6, W8, W11)

A page pins the widget versions and the runtime it was shipped with: a new
widget version never changes a page nobody re-shipped, and
`ravi pages outdated` says what is behind. The theme follows the pointer
live only on private routes, where the viewer is a signed-in member and the
runtime can ask the Console; public pages keep the shipped snapshot, so a
public page never depends on a Console call to look right. The live theme
goes through the exec dialect (`ravi.pages.theme.get`) instead of a separate
`/_ravi/theme/*` route, so it reuses the Pages session, `uses` and rate
limits.

## Views keep the access contract (W7, W12)

`layout.widget` is only a default drawing for a view, checked when saved and
never able to invalidate the view. Buttons are the four verbs of the view
connectors; a button the view does not allow is not drawn, and the
confirmation is built from the action, so a misleading label cannot hide what
a write does.

## Accessibility belongs to the pieces

Screen readers and agents that operate a page (Page Chat, browser agents,
`ravi pages read`) both read the accessibility tree. Making it a property of
the pieces, enforced by the lint and the renderer, means a widget cannot
forget it; `data-ravi-row`, `data-ravi-field` and `data-ravi-value` give
agents the raw values without parsing formatted text, and static widgets are
prerendered so readers without JavaScript see them.

## Publishing like skills (W4, W10)

Themes and widgets reuse the Library's scopes, versions, proposals and
review (`console/library`): developers and agents propose, scope admins
publish, and only people set the active theme, because one pointer change
restyles every page of the organization or project.
