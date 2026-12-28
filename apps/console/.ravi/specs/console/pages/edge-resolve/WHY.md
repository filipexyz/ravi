---
id: console/pages/edge-resolve
mode: why
---

# Why Edge Resolve Exists

The first Ravi Pages implementation routed every object request through:

```text
Worker -> Console resolve API -> Postgres -> R2
```

That was correct for security while private auth was being hardened, but it is
not the right cost shape for public hosted artifacts.

Public traffic can be high-volume and low-value per request. Charging every CSS,
JS, image, and HTML request through Vercel Functions and Postgres creates an
avoidable cost multiplier and exposes the control plane to denial-of-wallet
traffic.

An active edge manifest keeps the commercial and security boundary intact:

- Console still owns writes and policy.
- R2 remains private.
- Worker still validates final object ownership.
- Public reads avoid Vercel/Postgres in the hot path.
- Private reads still re-enter Console authorization.

This follows the intended split:

```text
Console = control plane
Worker + R2 = serving data plane
```

The activation sequence deliberately writes a non-servable `pending` barrier
before the database active pointer changes, then writes the `ready` manifest
after commit. R2 calls are kept outside database transactions so publish latency
or storage failures do not hold Postgres locks open.

If a later step fails after the pending barrier, Ravi rewrites the active edge
manifest from the database active release when one exists. That keeps the
database authoritative while avoiding a long-lived pending edge state caused by
a failed publish attempt.

The Worker manifest cache defaults to zero until Ravi has explicit invalidation
or versioned pointer semantics. Serving stale public content for a few seconds
after a private transition is not acceptable for production private Pages.

Artifact version files are represented once in the edge manifest and referenced
by routes. A single artifact can power multiple routes, so duplicating the full
file list per route would make release activation slower and increase R2 read
payload size.

Enterprise-first rollout also matches current business reality. We can operate
with manual quotas and higher support expectations now, while keeping the
technical model ready for self-serve plan limits later.
