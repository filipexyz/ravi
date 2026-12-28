# Why

Email touches private customer content, identity, outbound trust, abuse
controls, and billing. If the CLI becomes the first implementation surface, the
product semantics will drift into local command handlers and become harder to
secure, test, or reuse from agents and Workers.

Server-first implementation gives Ravi one source of truth for policy,
encryption, audit, metering, and provider boundaries.
