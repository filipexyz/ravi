---
id: console/pages/password-access
mode: runbook
---

# Ravi Pages Password Access Runbook

## CLI

Protect `/` using the saved Console project scope:

```bash
ravi pages password set <site>
```

The command prompts twice without echoing the password. For non-interactive
automation, pass the secret through stdin without placing it in arguments:

```bash
ravi pages password set <site> --stdin < /secure/path/page-password
```

Inspect safe state:

```bash
ravi pages password status <site> --route / --json
```

Remove password access and choose the replacement access mode explicitly:

```bash
ravi pages password remove <site> --route / --visibility private
```

There is intentionally no command that prints or recovers the current
password.

## Configure

1. Open the target Pages host/route as an authorized operator.
2. Choose `Com senha` in Console or the operator overlay.
3. Enter a new password twice; the current password is never readable.
4. Confirm the safe projection reports `configured=true` and the route/site
   effective visibility is `password`.
5. Open a private browser window and verify the challenge, wrong-password, and
   correct-password flows.

## Rotate

1. Replace the policy password from an authorized control surface.
2. Verify the policy version increments.
3. Verify a browser holding the previous cookie is challenged immediately.
4. Verify the new password creates a new working session.

## Remove

1. Change the route/site visibility away from `password` or explicitly clear
   the policy.
2. Confirm the policy is disabled and previous cookies no longer authorize.
3. Confirm content behavior follows the newly selected visibility.

## Incident Checks

1. Correlate by request id, site id, route id, and coarse reason only.
2. Never request or paste the customer password, hash, cookie, or auth secret.
3. Confirm no protected R2 GET happened before successful resolve.
4. Check rate-limit and denied-verification events.
5. Rotate the policy when credential disclosure is suspected.
