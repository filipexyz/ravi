# Why Ravi Pages Captures

Visual previews make a Page inventory scannable and give agents a stable visual
artifact for review. Modeling a capture set instead of a single mutable
`thumbnailUrl` preserves source lineage and lets the same API later return a
full-page sequence.

Browser execution belongs beside the Pages Worker because Cloudflare Browser
Run can render URLs with JavaScript and write directly to the existing private
R2 bucket. Authorization and artifact state remain in Console so provider
details do not become product identity or leak into OSS Ravi.
