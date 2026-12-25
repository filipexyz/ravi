# Runbook

## Encrypt Inbound Message

1. Resolve organization, project, mailbox, and route.
2. Generate a message CEK with CSPRNG.
3. Encrypt raw MIME with authenticated encryption and AAD.
4. Encrypt extracted subject/body/headers with distinct nonces.
5. Wrap the CEK under the mailbox/project/org key hierarchy.
6. Persist only ciphertext refs, hashes, sizes, and safe metadata.
7. Emit `mail.message_encrypted` audit and usage events.

## Decrypt Message For Agent

1. Resolve actor and runtime session.
2. Validate organization/project/mailbox grant.
3. Validate requested message belongs to the granted mailbox.
4. Unwrap the CEK only for the operation lifetime.
5. Decrypt only the requested payload.
6. Avoid logs, analytics, traces, and durable cache of plaintext.
7. Emit `mail.message_decrypted` audit.

## Rotate Mailbox Keys

1. Create a new key version.
2. Mark new key version active for new writes.
3. Keep old key version decrypt-only.
4. Schedule rewrap/re-encrypt jobs if required.
5. Verify decrypt across old and new versions.
6. Retire old key only after retention and recovery checks.

## Incident Response

If plaintext email appears in logs, analytics, or database columns:

1. Treat as a security incident.
2. Stop the leaking path.
3. Identify affected organization/mailbox/message scope.
4. Purge logs if supported by provider retention controls.
5. Rotate impacted keys if key material or plaintext exposure justifies it.
6. Notify stakeholders according to the security policy.
