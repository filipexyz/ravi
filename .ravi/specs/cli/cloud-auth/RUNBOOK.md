# Cloud Auth / RUNBOOK

## Login Debug

```bash
ravi login --console https://console.ravi.bot --json
```

Check:

- Console auth config endpoint is reachable.
- Browser/device verification URL is shown and already includes
  `?user_code=<issued-code>` (example shape:
  `https://console.ravi.bot/cli/authorize?user_code=<CODE>`).
- JSON `auth.authorizationUrl` / `auth.verificationUriComplete` match that
  complete URL. Do not open the bare `/cli/authorize` page; it does not bind
  the pending device grant.
- CLI does not require a client secret.
- Exchange endpoint returns Ravi CLI credentials.
- Credentials are stored outside stdout, keyed by `consoleUserId` under
  `~/.ravi/cloud-auth/users/<userId>/credentials.json` (mode `0600`).
- `active.json` points at that user so `ravi whoami` stays correct.

## Whoami Debug

```bash
ravi whoami --json
```

Expected:

- user metadata is present;
- organization metadata is present;
- Console URL is present;
- local installation id is present;
- token expiry/scopes are present;
- no token material is printed.

## Refresh Debug

Trigger with an expired access token or server `AUTH_EXPIRED` response.

Expected:

- CLI attempts refresh once;
- refresh rotates credentials when successful;
- original command retries after refresh;
- revoked/invalid refresh deletes local credentials and asks the user to login.

## Login Lost Debug

Symptom: Console commands answer `AUTH_REQUIRED`/`AUTH_EXPIRED` and
`ravi cloud scope show` has no organization.

- `cat ~/.ravi/cloud-auth/login-lost.json` names when and with which code the
  login was lost (no token in it);
- a daemon log line "CLI credentials were already refreshed by another local
  process" is the Console's race answer: two processes refreshed at once;
- `~/.ravi/cloud-auth/refresh.lock` exists only while a refresh runs; a lock
  older than two minutes or whose pid is gone is broken by the next refresh;
- the owner gets an approval link in their own chat; approving it with the same
  Console account brings the login back. `ravi login` on the machine is the
  fallback only when the notice says no link could be made. Agents never
  approve it.

## Publish Debug

```bash
ravi artifacts publish <artifact-id-or-path> --project <project> --json
```

Check:

- local artifact resolves before upload;
- manifest uses relative asset paths;
- absolute paths are not used as cloud identity;
- server safe error codes are preserved in JSON;
- successful response includes cloud artifact id and version id.

