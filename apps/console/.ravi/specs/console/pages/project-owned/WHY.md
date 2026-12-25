---
id: console/pages/project-owned
mode: why
---

# Why Project-Owned Pages

The previous Pages model let projects own many independent Ravi-hosted site
slugs. That was flexible, but it created operational ambiguity:

- a site slug could live in the wrong organization or project;
- publishing required both a project ref and a site ref;
- users thought "page" meant a published URL, while the system often meant a
  mutable host record;
- Console screens had to explain hosts, domains, routes, releases, and pages at
  once;
- agents confused site creation with content publication.

The better product model is that a project has a public presence, and pages are
routes inside that presence.

This matches the user's mental model:

```text
org acme + project core -> acme-core.ravi.page
project core docs -> acme-core.ravi.page/docs
```

`org-project` ordering is intentional. It keeps the organization visible first,
clusters related hosts together, and avoids making project slugs globally
unique. `acme-core.ravi.page` and `globex-core.ravi.page` can both exist without
renaming either project.

It also keeps the future governance model cleaner. Permissions, billing,
audit, project membership, agents, artifacts, and specs already center on the
project. Pages should inherit that center instead of creating a parallel public
identity layer.

Custom domains still give flexibility for branded URLs. Extra `*.ravi.page`
slugs are the wrong abstraction for that; they should either be routes under
the same project or separate projects.
