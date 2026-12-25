# Why

Email costs are multi-dimensional: messages, recipients, bytes, attachments,
storage, parsing, delivery events, suppressions, and decrypt/read operations.

If Ravi launches agent mailboxes before usage attribution exists, pricing and
abuse controls become guesswork. Metering from the beginning lets enterprise
customers see usage while keeping plan enforcement separate.

Inbound can be very cheap with Cloudflare, but outbound and deliverability can
become expensive or constrained. Provider-neutral metering keeps us free to move
high-volume outbound to SES later without changing customer-facing usage.
