# Checks

- `/org/mail` renders domain, mailbox, and recent message metadata.
- `/p/:projectId/mail` renders project-scoped mailboxes.
- Creating a mailbox creates a local-part delivery route.
- `+` is rejected for canonical mailbox creation.
- Message metadata does not include plaintext body, subject, raw MIME, headers,
  attachments, sender, or recipients by default.
