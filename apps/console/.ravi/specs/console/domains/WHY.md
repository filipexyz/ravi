# Console Domain Claims / WHY

## Rationale

Pages and Mail both need customer domains, but they need different DNS records,
provider setup, readiness, billing, and failure handling. Treating a domain as a
single product-specific table would force the first product that implements it
to own the customer relationship for every future product.

The better model is:

```text
organization proves domain ownership once
  -> Pages binds hostnames for web serving
  -> Mail binds hostnames/domains for MX and sending
```

This lets a customer verify `empresa.example` once, serve `www.empresa.example` through
Pages, and receive mail on `mail.empresa.example` without duplicating ownership
verification or creating cross-product conflicts.

## Why Bindings Are Separate

Pages readiness means edge route, TLS/certificate, active site, release, cache,
and private access are correct.

Mail readiness means MX/routing, DKIM/SPF/DMARC/bounce records, mailbox routes,
abuse controls, and inbound/outbound policy are correct.

Those states should not share a single `verified` flag.

## Why Existing Tables Are Not Enough

The current `domains` table is Pages-shaped: it has project and deployment
fields. The current `mail_domains` table is Mail-shaped: it has provider adapter
and mail readiness fields. Neither should become the durable root owner of a
customer domain for every Ravi product.

Future implementation can migrate incrementally, but the contract should point
toward a shared root claim with product-specific bindings.
