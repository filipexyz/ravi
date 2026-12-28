---
id: console/pages/upload
mode: why
---

# Upload Rationale

Direct-to-storage upload keeps the Console out of the large-byte path and
avoids app server body limits, function timeouts, and unnecessary byte proxying.

The Console still owns authorization and finalization because object storage is
not the product boundary. This preserves audit, quota, route policy, visibility,
and release atomicity.

Per-file signed uploads are more work than a single broad credential, but they
reduce blast radius and let the Console validate expected file path, size,
content type, and hash before activation.
