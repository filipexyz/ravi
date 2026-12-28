---
id: console/pages/viewer-assertions/cli
mode: why
---

# Why A CLI Audience Surface

Pages viewer assertions are minted in the browser, but the audience registry is operator configuration. Agents that publish a site need to register `aud` and origins from the same local Ravi session they already use for Pages, without a separate Console click-path.

The HTTP contract stays on Console so origin rules, project access, and audit remain next to the existing registry. The OSS command only transports `:siteRef`, `aud`, and origins.
