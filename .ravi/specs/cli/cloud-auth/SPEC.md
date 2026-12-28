---
id: cli/cloud-auth
title: "Cloud Auth"
kind: capability
domain: cli
capability: cloud-auth
status: draft
normative: true
owners:
  - ravi-dev
applies_to:
  - src/cli
  - src/cloud-auth/client.ts
  - src/cloud-auth/turn-actor.ts
  - ravi login
  - ravi whoami
  - ravi logout
  - ravi link
  - ravi unlink
  - ravi artifacts publish
tags:
  - cli
  - auth
  - artifacts
  - console
---

# Cloud Auth

## Intent

Cloud Auth lets local Ravi authenticate to a Ravi Console-compatible service so
the CLI can publish local artifacts and operate cloud-scoped project resources.

This open-source spec defines only the local CLI contract and safety rules. The
proprietary server policy for Ravi Cloud, Ravi Pages, billing, quotas, hosted
artifact serving, and private asset auth lives outside this repo.

## Boundary

- The CLI MAY support linking to `console.ravi.bot` or another configured
  Console-compatible base URL.
- `ravi login` MUST default to `https://console.ravi.bot` and MUST select an
  alternate Console-compatible service only through the explicit `--console`
  option.
- `ravi login` MUST NOT prompt for, discover, or silently reuse an unrelated
  product endpoint.
- The root auth surface MUST NOT expose a generic `--endpoint` option,
  product-specific installation enrollment, or a post-login provider module.
- An independent product or integration MUST use its own SDK, credentials, and
  login surface instead of repurposing Ravi Console credentials.
- The CLI MUST NOT embed WorkOS secrets, Console secrets, provider tokens, or
  Ravi Cloud business policy.
- The CLI MUST treat the Console API as the authority for organization,
  project, artifact publish permission, visibility policy, quotas, and hosted
  URLs.
- The CLI MAY expose generic commands that work against the public Console API
  contract.
- The CLI MUST keep local artifact primitives usable without requiring cloud
  login.

## Commands

The CLI SHOULD support:

```bash
ravi login
ravi login --console https://console.ravi.bot
ravi whoami
ravi logout
ravi projects list
ravi projects create <slug> --execute
ravi artifacts publish <artifact-id-or-path> --project <project>
```

Commands consumed by agents MUST support `--json`.

`ravi login` SHOULD open a browser when possible and MUST also print a fallback
verification URL/code for headless or remote environments.

When Console issues a device `user_code`, the URL that humans and agents open
MUST already include it as the `user_code` query parameter:

`https://<console>/cli/authorize?user_code=<CODE>`

The CLI MUST NOT present the bare `/cli/authorize` page as the link to open.
That page does not bind the pending device grant. If Console omits
`verification_uri_complete`, the CLI MUST construct it from `verification_uri`
plus the issued `user_code` (URL-encoded). The printed code MAY still be shown
as a fallback, but the URL itself MUST already contain it.

`--json` MUST expose the same complete URL on `auth.authorizationUrl` and any
other URL field agents copy (`verificationUriComplete`, `verificationUri`).

## Auth Flow

The CLI SHOULD implement a browser/device OAuth flow:

1. Fetch public auth config from Console.
2. Start provider login using public client metadata.
3. Display the complete verification URL (with `user_code`) and the user code
   when provided.
4. Poll or receive completion according to the provider flow. While polling,
   keep the same device code and retry `AUTH_PENDING`, `RATE_LIMITED`, and
   `SERVER_UNAVAILABLE` until the login timeout. `AUTH_PENDING` waits the
   configured poll interval. `RATE_LIMITED` and `SERVER_UNAVAILABLE` wait with
   exponential backoff and jitter, and wait at least as long as a positive
   `Retry-After` when the response exposes one. Any other auth error stops the
   poll immediately, and so does a `SERVER_UNAVAILABLE` that reports an auth
   misconfiguration (`invalid_client`, missing client or endpoint). Once the
   provider grants a token, retries reuse it and only repeat the Console
   exchange, because the device code is single-use. Reaching the timeout stops
   further retries.
5. Send the provider access token to the Console exchange endpoint.
6. Store only Ravi-owned CLI credentials returned by Console.
7. Use Ravi CLI access token for API requests.
8. Refresh through Console when the access token expires.

The CLI MUST NOT use browser session cookies as its API credential.

## Local Credential Storage

The CLI MUST store Console session material (access/refresh JWT used to call
Console and Link as that user) in a **multi-user** store keyed by
`consoleUserId`. A single overwriteable file is not enough.

Linux is the primary target. The store MUST NOT make macOS Keychain the only
backend.

Layout:

```
~/.ravi/cloud-auth/
  active.json                         # { activeUserId, backend } mode 0600
  users/<consoleUserId>/
    credentials.json                  # Console session JWT only, mode 0600
  bindings/<contactId>.json           # identity IDs + TTL, no tokens, mode 0600
```

Directories MUST be mode `0700`. Credential files MUST be mode `0600`.

`ravi whoami` MUST read the **active** user (`activeUserId` pointer). `ravi
login` MUST write that user's slot and update the pointer. `ravi logout` MUST
remove the login it logged out (the one it read and the one a renewal made of it) and any saved login of that same
account, and no other account's; when other users remain, it points at another stored user. The removal is decided under
the store lock, and the slot of the account that logged out is looked at whatever the active pointer says by then, in the
file store and in a secret store alike (the legacy slot when the login names no account). A saved login is the logged-out one when it has the same account id (when both name one) or is a renewal of it (the same `loginId`: the Console login mints one per login, every renewal of it carries it and another `ravi login` of the same machine, even by the same person, does not; the installation and `createdAt` prove nothing, a new login of the machine has the same installation and copies the `createdAt` of the login saved next to it), or has the same refresh token (the way a login is recognised while a renewal is being made), or, for the removal only and when neither login names an account id, carries the same e-mail (the same person; the renewal helper never takes a login by e-mail); a login saved before `loginId` existed is told by account id, by refresh token or (for the removal only, when neither login names an account id) by e-mail, and never by `loginId`, so a saved login that names no `loginId` and is new, or whose refresh token changed, since the logout began (the logout records what is saved before it reads its login, in one step with that read and under the store lock, so a renewal being saved by another process is seen whole: before it or after it, never between its slot and its selection; when the lock does not come in its wait the logout stops there, before it asks the Console for anything, with a retryable local error (`SERVER_UNAVAILABLE`, words that say the saved logins are being changed by another process and that nothing was removed or revoked): without the lock it could not tell a renewal being saved from nothing left, and a revocation that the removal then could not follow would leave the Console session and the saved login apart) may be the renewal of such a login (another process saved it while the logout ran, even one that learned the account id or the installation): it is kept and the command says so (`incomplete`), never counted as removed, and one that did not change (another account saved before this version) is not a renewal, since a renewal rotates the token. When the file that names the selection exists and cannot be read at the start, no login is read from it and the logout stops with an error (nothing is removed and no session is revoked) rather than saying no login is saved. The error is a local one, never the Console's: its words say that the logout was not completed and that nothing was removed or revoked, and its next step is the one that works for what failed. A selection that does not parse or names nobody is `CREDENTIALS_INVALID`, not retryable, and the next step is `ravi login` (it saves the selection again) and then `ravi logout` (which logs out that new login, so the next step also says to run `ravi whoami` and `ravi logout` again while a login that was to leave is still saved; the login the broken selection hid stays on the machine until then), since repeating the logout alone does not help; a lock file of the saved logins that this user cannot open (a directory in its place, no permission) is `CREDENTIALS_INVALID`, not retryable, with the access or the file as the next step, and one that fails for a reason that passes (`EIO`, `EMFILE`) is the retryable local error (for the logout's first read; every write and removal that finds it unopenable keeps the retryable error); a selection this user cannot open (`EACCES`, `EPERM`, a read-only or looping path) is `CREDENTIALS_INVALID`, not retryable, and the next step is to restore this user's access to the cloud-auth directory; a read that failed for a reason that passes (`EIO`, `EAGAIN`, `EBUSY`, a failure of unknown kind) is `SERVER_UNAVAILABLE`, retryable, with the logout to be run again. The words are made locally from a closed set (no path, id, e-mail or token), the diagnostic says the provider is `local`, and the same codes made by a Console response keep the catalog words. A selection file with the wrong mode keeps its behaviour (`CREDENTIALS_INVALID` with the catalog words, exit 1, nothing removed). Installation and `createdAt` decide nothing. A slot that held the login (or a renewal of it) when the logout began, that the removal did not remove and that no longer holds that token, was emptied or taken by another process: the login moved to a slot the logout may not be able to list (a secret store has no list of logins), so it says `incomplete` (`may-be-renewal`) and never "nothing left". The same holds when the only position removed is the legacy one, the selection was on another account when the removal began and the saved logins are held by a store with no list (a secret store): the login may have been saved under the account a `whoami` learned, where this store does not show it, so removing one position proves nothing about the rest of the login; the logout cannot confirm that nothing of it is left on this machine and says `incomplete` (`may-be-renewal`) even when nothing moved (the closed side). A login that was renewed on the way (a new token, the same `loginId`) and that this very removal found and removed is not a move. The removal judges each store by ITS OWN copy: the two stores can hold the same login (versions that differ), or one the login and the other another login, and only the copies of the logged-out login are removed, from the store that holds each; another login a store holds in the same position stays saved and selectable, and a removal a store does not do is a retryable error, never a success. The legacy position is always looked at, for a logout of an account too: a copy there that names no account and carries the `loginId` of the logged-out login is a copy of it (the leftover of a promotion whose removal had no effect) and is removed with it; a copy with no `loginId` anywhere cannot be told and stays (the limit declared for a login saved before `loginId` existed). A write that CONTINUES a login (a renewal of it, or the identity `ravi whoami` learned for it) never replaces ANOTHER login in the slot it writes (every store's copy of that slot is looked at before anything is stored; another login is told by its `loginId` when both have one, when only ONE of them has one it is another login (no tie of version), and by the account when neither does, so a new login of the same account is another login) and never takes the selection from another login: with another login in the slot the continued login is stored in ITS OWN copy (the store that holds it, in place) and the other login's copy is never touched or replaced; when the continued login has no copy of its own in the slot, or the store that must take it refuses the write while the other login holds the other store's copy, nothing is stored and the renewal is kept to be stored later (as for a login that is not the active one); the date stored for the continuation of a login that is NOT the effective one of the slot is never later than, and never equal to, the date of the other login's copy (a read takes the newest copy and, on a tie, the primary store's), so the login a new reading finds does not change (the effective copy is the newest one of the slot, on a tie the primary store's; it does not depend on which account is selected, so the login a slot reads, selected or not, renews with its own date and stays the one it reads); and the selection moves only while the active login is the continued one. `ravi whoami` stores the identity it learned only while the active login is still the one it read (or its renewal), decided under the store lock before anything is stored: a login another terminal made the active one meanwhile keeps the selection and its slot, and a selection that cannot be read stores nothing (so no second copy of the login is left under the account). A removal never selects the login that names no account: another account is selected, and with none left nothing is selected, the legacy login stays saved and the command says so (`unselectedLogin: true`, and a line in the text); coming back to it is an act of the operator, never a side effect of a logout: `ravi logout` with nothing selected logs out the login that names no account and is still saved (it is revoked and removed, and the command says so), and `ravi login` signs in again. When the login `ravi logout` was asked to log out cannot be read, what is removed is decided as the paragraph "Logout of a login that cannot be read" below says. A second `ravi logout` is `removed` in a secret store as it is in the file store: nothing selected is not a renewal that moved elsewhere. A refusal of a renewal removes only the copies that hold the refused token, from the store that holds each; another login in the other store stays saved and is what the selection reads. When the login was READ as holding the refused token but no store's copy is seen holding it on the second look (a lookup the secret store did not answer), nothing is removed and the refused login stays saved, to be tried again by the next renewal; the same holds when the selection cannot be read at that moment (a slot that cannot be named is never emptied). When the legacy position cannot be read (a copy that is not readable, in either store), the logout of an account cannot confirm that nothing of the login is left and says `incomplete` (`unconfirmed`). A copy in the file store dated in the future (one that no write of this machine made, which no read uses) is not judged by the logout or by a continuation (it changes no answer of either); the removal of the whole slot of the account clears it with the slot. This holds for a login that has a `loginId` too wherever the saved logins cannot all be listed (a secret store): the name says what a renewal is, not where it was saved, and another login that took the slot proves nothing about where the renewal went; in the file store, where every login is listed, a login with a `loginId` is found by it wherever it is saved. A slot that could not be read when the logout began, and that this removal did not remove, is not taken for empty of the login (`unconfirmed`). A saved login that the refusal of this command's own renewal removed is counted as removed by this command (`localRemoval: "removed"`), and the slot it leaves empty is no sign that the login moved. When the logged-out login names no account id and a saved slot cannot be read at any point of the removal, the logout cannot confirm that nothing of the login is left and says `incomplete` (`incompleteReason: "unconfirmed"`); when the slot that cannot be read is the login's own legacy slot at the first look of the removal the command stops with an error (never a success) and the login stays saved, and at a later look (the slot read before and cannot be read now) it is `unconfirmed`; when several reasons apply the one said is `names-nothing`, then `unconfirmed`, then `may-be-renewal`; another login saved meanwhile (another account, or one with no id next to ours) is never removed, renewed or logged out by that logout, and the renewal the logout makes is never written into the slot of another login (nor over a slot that reads as nothing while the selection names it, nor while the file that names the selection exists and cannot be read or cannot be told from absent (only a file that is not there is "no selection"): a login that cannot be confirmed as its own is never written over) and never takes the active pointer from another login. A pointer that names a login that cannot be read (an error, a refused lookup of the secret store) is a selection that exists, not the absence of one: the renewal made for the logout never takes it, and removing the logged-out account does not clear it. When the logged-out login names neither an id nor an e-mail and a saved login that names neither is not provably a renewal of it, that login is kept and the command says so (`localRemoval: "incomplete"`, `success: false`, `loggedOut: false`, `incompleteReason` `names-nothing`, `may-be-renewal` or `unconfirmed` (the text is neutral, tells to check `ravi whoami` before running `ravi logout` again, and never prints an id, an e-mail or a token), process exit code 1, never "removed"; the audit event of the command says `outcome: succeeded` and carries no exit code, because the command returned normally; the process exit code and the payload are the failure signal). The early returns (invalid credentials removed, no login stored) carry `localRemoval` too. The result keeps two facts apart: `revoked` is the Console session and `localRemoval` (`removed`, `none-found`, `incomplete`) is the saved login of this machine. The renewal the logout may need (the Console answered the logout with an expired session) is written without taking the active login from another account that became active meanwhile, so the removal of the logged-out account never clears the pointer of the account the person is using; where the secret store cannot list its logins, no other account is promoted when the active one is removed, and the person logs in again. A write of an identified login that does not take the active pointer never deletes the legacy login that stays saved. A write of an identified login that DOES take the pointer from the legacy login removes the copies of that legacy login (in the secret store and in the file store) only when it is proven to be the same login (the same refresh token, the same `loginId`, or a renewal that says which token it replaces and that token is the legacy login's: `ravi whoami` learning the account, a renewal that carries its `loginId` or names the token it replaced), and only after the promoted login reads back under its account; a login of another account with no tie to the legacy one (`ravi login` as another person while the legacy login is active) leaves the legacy login saved in every store, selected no more, and never revokes or logs out anything on the Console. The two stores may hold DIFFERENT versions of the legacy login (a renewal the secret store refused fell back to the file): every copy of the lineage is removed (the copy with the original token, one with the same `loginId` as the promoted login, one with the token the renewal replaced), the newest or not. A copy that is another login, one that cannot be read, a legacy login that cannot be read when the write is made, a removal a store refuses and a renewal that rotated the token of a login with no `loginId` in the same write that learned the account (no tie to prove) are kept. The command MUST NOT report
success while a saved login of that account is left: a store that stays busy for the whole wait, a removal the secret
store refuses or a login still saved afterwards ends in a retryable error (`SERVER_UNAVAILABLE`, nothing printed as
removed, exit non-zero), and the logout can be repeated.

The removal of a refused renewal's login reads the selection ONCE and strictly: a selection that cannot be read answers `busy` and removes nothing, and the account the selection names is the active one (answered `removed`, never `removed-inactive`) whatever the first read of its slot said. A renewal whose own copy is the slot's effective one and whose date is not after another login's newest copy (the clock went back) is dated 1 ms after it, unless that copy is dated in the future beyond the skew the readers allow, so the login the slot reads keeps being the one it renewed.

Logout of a login that cannot be read. What is removed is decided in ONE critical section under the store lock, from what is saved at that moment, about ONE slot read once and strictly (the selected account, or the legacy slot when nothing is selected); each store's copy of that slot is judged on its own and nothing chooses the target again, so a login another terminal saved or selected meanwhile is never the one removed. An old credentials file that cannot be read is raised first, under the lock already held (the logout never waits for its own lock). A login that reads now is never removed (a retryable error says to run the logout again). Only a copy PROVED invalid is removed, from its store: one that was read and whose content, format or file mode is invalid (`CREDENTIALS_INVALID`). A copy that parses stays saved, and so does a copy whose read, or whose check of the file mode, failed for another reason (an I/O error proves nothing about the copy). When a copy was kept, or when a secret store answered "nothing" (its lookup answers the same when the item is absent, when the store is locked and when its prompt was refused, so that answer does not prove the slot empty), the logout is NOT complete: the command says `incomplete` (`incompleteReason: "valid-kept"`, `success: false`, `loggedOut: false`, `revoked: false`, exit 1), the selection stays on the slot, and the next logout, with the store answering, reads, revokes and removes what is left. This holds on both positions: with nothing selected (the legacy slot) a secret store that answered "nothing" also makes the logout `incomplete`, and no selection is made (CX-B25). Only when every store was asked and none holds a copy that reads, the copies proved invalid go, the slot is gone and the selection moves on to another account, decided from the selection read at the start (`localRemoval: "removed"`).

The refresh lock is PUBLISHED with its owner already written: the owner is staged in a file of its own and linked to the lock path in one step, which fails if the path exists, so a lock file anyone can see names its owner, and a creator that is suspended before the publication holds nothing and, resumed, waits for whoever took the lock. The lock is dated from its publication (the staged file is touched right before the link and the lock again right after it), so a creator delayed before publishing does not publish a lock that already looks as old as the stale limit; a holder that is stopped for the whole stale limit after publishing is the limit already declared for every holder. A staged file left by a process that died before linking is a stray file, never a lock. Where the file system has no hard links (`EPERM`, `ENOTSUP`, `EOPNOTSUPP`, `ENOSYS`, `EXDEV`) the lock is created exclusively and its owner written after (the older way): a lock with no owner written yet is live for the owner grace (5 s), and a creator suspended longer than that, whose empty lock a waiter judged by age, took away and replaced with its own, checks after it writes that the file at the lock path is still the one it created (or already names it) and, when it is not, does not run and waits for whoever holds the lock.

A lock file that cannot be opened (a directory in its place, no permission) is the same retryable error for every write
and removal of the saved logins: none of them is made (the logout's own first read says it with local words and, for a lock file this user cannot open, as not retryable, see the selection above). (A state directory that cannot be prepared at all is the
exception: there is nothing to serialize, and the write reports its own failure.) Two things that are not changes of the
saved logins still go on without the lock, additively: the mark of a consumed refresh token and the loss notice are
written (never pruned or removed), and the migration of a legacy login file is left for the next call. A renewal is not
sent while its lock file cannot be opened (the call ends with a retryable error, nothing is sent, marked or reported as
lost, and a queued batch keeps its attempt). A renewal the Console had already accepted when the lock file stops opening
is not lost: it is kept in the process for the next try, and the mark of the consumed token is still written to disk. The same holds for any failure of the writer once the Console accepted the renewal, a busy store or a native failure of the file (EIO, ENOSPC, EACCES): the renewal is kept, the error is the retryable one, and whatever waited on the login keeps its attempt (a queued batch on its last attempt is neither spent nor dead-lettered); only a refusal that names itself (the approval no longer applies, the login was replaced) keeps its own meaning. A
read that meets a legacy login file while the lock cannot be had reads no login until the migration runs (it never
throws for it); the writes and removals refuse meanwhile, so no login is lost. Only a system without `flock` runs
without the lock, with the warning declared above.

A writer that decides on purpose not to store a renewal (the login it renews is not the active one any more; the
daemon's authority reader) answers `RENEWAL_NOT_WRITTEN`: the renewal is kept in the process and the consumed token stays
held back, exactly as for a renewal that could not be stored.

Declared limits of the removal by identity: a connector session removes through the generic removal of its own login
(`connector-auth`), which does not take the refused token as a condition; and a secret store that answers a failed lookup
with the same empty answer as an absent login (`security` or `secret-tool` with a non-zero status) cannot be told from an
absence, so a removal there is confirmed by the lookup that already reads as empty.

Legacy `~/.ravi/cloud-auth/credentials.json` MUST be migrated into
`users/<consoleUserId>/` (or `users/_legacy/` when the user id is not yet
known) and then removed.

### Secret backends

The CLI MUST use a capability-detected backend abstraction:

1. **Default portable (Linux-first):** `users/<userId>/credentials.json` mode
   `0600`, directory `0700`. This is the default on every OS.
2. **Optional:** FreeDesktop Secret Service / libsecret when `secret-tool` is
   available (`RAVI_CLOUD_AUTH_BACKEND=libsecret` or `auto` on Linux).
3. **Optional:** macOS Keychain when `security` is available
   (`RAVI_CLOUD_AUTH_BACKEND=keychain` or `auto` on Darwin).

`auto` MAY prefer an optional backend when present. Unavailable optional
backends MUST fall back to the portable file store. The CLI MUST never require
macOS.

### Threat model

- The host operator can read local files, including `0600` credentials.
- Connector / provider OAuth tokens (Gmail, Slack, etc.) MUST never be stored
  on disk. Those stay on the `link.ravi.so` Worker.
- Console session JWTs are not provider tokens. They are Ravi-owned CLI
  credentials for Console/Link as that Console user.
- Connector tools use only the active `ravi login` session, and only for the
  operator's own turns: the terminal, the operator's own direct chat (a
  contact whose `consoleUserId` is the active user), and routines the
  operator owns (`cli/connectors`). Every other turn fails closed with exit 3
  before any remote call. They MUST NOT use the operator session for anyone
  else's turn, and MUST NOT borrow another user's stored session, even for a
  contact linked to that user.

The CLI MAY cache non-secret metadata such as:

- Console base URL;
- user id/email/display name;
- organization id/name;
- local installation id, which MUST be the Console's `localInstallation.id`
  from the exchange, refresh or `/api/cli/me` response (a locally generated
  id is replaced on the next `/me`);
- token expiry;
- granted scopes;
- TTL'd actor-binding IDs (contact, consoleUserId, orgId).

`ravi login` sends `installation.machineFingerprint` from a random key kept at
`<stateDir>/cloud-auth/installation-key` (mode 0600, survives logout), so the
Console reuses the same installation when the same user logs in again.

## Token Handling

Access tokens SHOULD be short-lived.

Refresh tokens MUST be treated as secrets.

The CLI MUST refresh credentials before retrying an authenticated operation when
the server returns an auth-expired response.

If refresh fails with revoked, reused, or invalid credentials, the CLI MUST
delete local credentials and require `ravi login`.

A renewal the Console answers with a success status whose body holds no readable
credentials (an empty body, a body that is not JSON, JSON without both tokens, or a
body that breaks while it is read, other than this process's own deadline or cancel)
is NOT a refusal: the Console rotates the refresh token when it accepts a renewal, so
it may already have renewed the login. It is a renewal that did not finish
(`RenewalAnswerUnreadableError`, a `ConsoleRequestInterruptedError` with
`CONSOLE_REQUEST_TIMEOUT`, `purpose: "login_refresh"`, `mayHaveRun: false` and not
transient, the same pair as every wait for a new login: the command that needed the
login did not run, and the doubt about the rotation lives in the marked token): the CLI
MUST keep the saved login, MUST NOT send that refresh token again (limit, shared with
the interrupted renewal: the mark is written to disk after the answer; if that write
fails, only this process holds it and another process could send the token), MUST record the
lost-login notice for the owner, and queued work keeps its attempt as for any wait for
a new login. Its words carry only the HTTP status, a content type that passes the
MIME `type/subtype` token grammar (anything else is named "an unexpected content type")
and the body size, never the body, and the CLI contract points to approving a new login. Covered by
the `keeps the saved login when the renewal answers a success status with ...` cases in
`src/cloud-auth/client.test.ts`, the rotating test Console case in
`src/cloud-auth/refresh-race.test.ts` and `src/cli/console-refusal.test.ts`.

### One Refresh Per Machine

The Console rotates the refresh token on every use and revokes the whole CLI
session when an already used token comes back after its two-minute race grace.
Every local process (daemon, channel runner, apps, one-off commands) holds the
same login, often in memory for hours, so a refresh MUST be single-flight per
machine (`refreshCredentialsForStore`, `src/cloud-auth/client.ts`):

- every refresh MUST run under the file lock `<state>/cloud-auth/refresh.lock`
  (`withCloudRefreshLock`, `src/cloud-auth/refresh-lock.ts`), shared by all
  local processes; where the system has a kernel lock (`flock`), a kernel lock on
  `refresh.lock.flock` is taken first and held for the whole refresh, so no
  second process of this version can be inside while the first one is, whatever
  happens to the lock file (a waiter that moves it aside and cannot give it back
  where there are no hard links, a date read as old, a holder stopped for longer
  than the stale limit); the holder touches the lock file while it refreshes, so a
  live holder is never judged stale by age; a lock whose holder is gone or that
  stopped being touched past the stale limit is broken without ever taking a
  live lock away;
- under the lock the refresh MUST read the stored login again; when it is the
  same login (installation and user) with a different refresh token, another
  process already rotated it, and that login MUST be used as it is (or refreshed
  from its newer token when its access token is about to expire). A process
  MUST NOT send a refresh token the store has already replaced;
- a refusal MUST delete the stored login only when the store still holds the
  refused token; when the store holds a newer login, that login is returned and
  nothing is deleted;
- the Console's race answer (409 `AUTH_PENDING`) MUST reach the caller as
  retryable, saying the newest stored login is used on retry;
- a refusal that loses the login (`AUTH_EXPIRED`, `AUTH_REQUIRED`,
  `INSTALLATION_REVOKED`, `CREDENTIALS_INVALID`) MUST say it is not retryable,
  why the login was lost and the cause, and point to the owner's approval of a
  new login, never to a terminal.

### Lost Login Notice

When a refusal loses the login, or a renewal does not finish and is not sent again
(the local interruption `CONSOLE_REQUEST_TIMEOUT` or `CONSOLE_REQUEST_CANCELLED`, see
the cloud error codes below, or a renewal answer that could not be read), the CLI MUST record it in
`<state>/cloud-auth/login-lost.json` (code, time, user id, user email,
organization; no token). No record is made while another account is the saved
login: nothing was lost for the owner, and the link would make the old account
active again. The first refusal records the loss; later refusals
(other processes that still held the login) MUST keep that record, so one loss
is one notice. A successful write of credentials of the account the record names (a new
login, a refresh) MUST remove the record; a write of another account's login
MUST keep it.

The daemon sweep (`runCloudLoginOwnerAlert`,
`src/signals/watch/cloud-login-owner-alert.ts`) MUST tell the owner in their own
direct chat once per recorded loss, whether signals are on or off, trying the
owner's chats in order; an unconfirmed delivery is not marked, so the next
sweep tries again. The owner MUST NOT need a terminal: the notice says what
stopped and that the Ravi resumes on its own, and carries a device-login
approval link (`startChatRelogin`, `src/cloud-auth/chat-relogin.ts`, on top of
`startCloudLogin`). The approved login is stored only when the approving
Console account is the one that was lost; another account stores nothing, and
a loss record that names no account (no user id, no email) gets no link at all
(fail closed). Recording a loss never loses the account that can be told: a record that names an account is not replaced by a loss that names nobody, a record that names nobody gives way to a loss that names an account (only that one can get a link), two losses that name nobody keep the first, and a loss of another account replaces the record. So that case does not happen in practice, every stored login
that names an account is remembered in `<state>/cloud-auth/last-identity.json`
(no token), and a loss of a login stored without identity is recorded with that
last known account of the same Console. The approval a daemon waits on is kept
in `<state>/cloud-auth/relogin-pending.json` (user-only; it holds the device
code, never sent to chat or logs) until the link expires, so a daemon that
restarts keeps waiting on the link the owner already has and an approval after
the restart still restores the login, with no second link. "Another account" is reported only when that account check
refused the login; any other refusal reaches the owner with its real cause.
The owner hears how it ended (restored, wrong account, expired, failed); a link
that did not restore the login is followed by a new one an hour later. When a
link is sent, the next one is held only for the link's validity plus five
minutes, written at send time, so a daemon restart that drops the pending
approval does not hold the next link for hours. Only when no link can be made does the notice name
`ravi login` on the machine, with the reason. The core picks the owner's
targets; channel adapters only deliver.

## Person Of The Turn

Authenticated Console calls (`ConsoleApiClient.requestJson` with an access
token) MUST carry `x-ravi-actor-contact: <contactId>` when the runtime turn
running the CLI was written by a resolved contact other than the operator, so
Console credits the write to that person through this installation's
`ravi link` binding (`console/ravi-link`, "Acting As The Person Of The Turn").

- The contact MUST come from the turn classification of
  `src/access/actor.ts` (`resolveAccessActor`), which reads the daemon's own
  record of the turn through `RAVI_CONTEXT_KEY`, or the context the daemon
  gateway runs the command under (the daemon's own environment has no
  `RAVI_CONTEXT_KEY`). The CLI MUST NOT take it from `RAVI_CONTACT_ID`, a
  flag or any other value the agent's shell can change.
- The operator's own turns, routines the operator owns, turns Ravi cannot
  attribute and calls outside a runtime turn MUST send no header: Console
  then acts as the `ravi login` user.
- A turn another turn produced (a session relay, a Slack thread bootstrap,
  report or return) whose producing turn acted for a contact MUST send that
  contact, read from the daemon's record of the producing context
  (`relayCallerContactId`). Verified work handoffs preserve a human runtime
  actor under `contacts/identity-graph/message-session-attribution`; the
  forwarding agent remains producer provenance. Notifications keep their
  agent actor and existing local refusals. A contact's request MUST NOT gain
  the operator's account by being relayed; a requester verified as the
  operator follows the ordinary operator classification.
- `/api/cli/auth/**` and `/api/cli/me` MUST NOT carry it.
- A failure to classify the turn MUST NOT fail the call; it sends no header.

Console decides who acts. With no active binding approved by that person,
reads keep the operator and writes are refused with `ACTOR_NOT_LINKED`; a
person who is not an active member of the session's organization gets
`PROJECT_ACCESS_DENIED` on writes.

When a call that named a contact gets `ACTOR_NOT_LINKED` (outside
`/api/cli/link/**`), the client MUST start that person's `ravi link`
(`cli/ravi-link`, "Started By A Refusal") before failing, and the error MUST
carry `details.linkFlow`: `awaiting_dm | dm_sent | already_linked |
unavailable`. Every surface (the CLI envelope, the gateway relay, the access
commands) MUST word the refusal from that value with local copy, exit 3,
with `suggestedAction` and a PT-BR `chatLinePt` for the person: "me chama na
DM" for `awaiting_dm` and `unavailable`, "te mandei um link no privado" for
`dm_sent`, a single retry for `already_linked`.

## Artifact Publish Contract

`ravi artifacts publish` MUST send a structured manifest to Console instead of
letting the server infer arbitrary local filesystem state.

The manifest SHOULD include:

- local artifact id when known;
- title/name;
- summary/description when known;
- version lineage;
- content hash;
- MIME type;
- size;
- relative asset paths;
- source session/agent metadata when safe;
- requested project;
- requested visibility.

Asset paths MUST be relative. The CLI MUST NOT send absolute paths as durable
cloud identity and MUST reject `..` traversal segments.

The CLI SHOULD upload content through the upload mechanism returned by Console.
Large file chunking and resumable upload are deferred until the Console API
specifies them.

## Error Contract

The CLI SHOULD map server errors into stable local messages and exit codes.

CloudAuthError message text is not a public diagnostic: it may contain the
Console or auth provider's response body. The public message and cause MUST
use the local catalog or the existing typed local projections (connector-turn
copy, TurnRefusalError, link flow, sanitized PAYLOAD_INVALID and Pages domain
setup, and the Console refusal below). Discarded opaque text MUST be marked as
[redacted:provider.body], without echoing body content, PII or arbitrary remote
details.

A Console refusal that names its reason is an addition to that, never a
replacement: the Console response body stays discarded and the cause STILL ends
with the [redacted:provider.body] marker. For a response that carried an HTTP
status and is PAYLOAD_INVALID, PROJECT_ACCESS_DENIED, ORG_ACCESS_DENIED,
PUBLISH_NOT_ALLOWED, CONFLICT or NOT_FOUND, `error.details` MAY carry a choice
among values Ravi owns, each checked by `src/cli/console-refusal.ts`: `reason`
MUST be a key of the reason catalog (any other reason drops the whole refusal
and the response reads as a refusal with no issue made from its message and the
marker present, see below),
`field` one of a closed list of input names, `requiredRole` one of a fixed list.
A field or role outside its list is omitted and the reason stays. The example
is NEVER read from the Console: Ravi writes it per reason. Prose from the
Console (a `rule` sentence) NEVER crosses, and a missing project, one the caller
may not see and a hidden one read as one sentence. A response that names a reason Ravi does not know
(a newer Console) is still a refusal, wherever and however the Console writes the
reason: any non-blank string, of any length and any characters, in `details.reason`,
`error.reason` or at the top level (the client carries that fact as
`consoleNamedReason`). It reads as the catalog copy of its code, or for
PAYLOAD_INVALID as the unknown-reason title, with no issue made from its message and
the marker present. The decision that a response is a Console refusal is a STAMP, not
a phrase: the contract envelope carries `consoleRefusal: true`, and the remote
gateway reader keeps the title the CLI wrote, for every refusal code, whatever
structured issues come with it (an issue names the field, it never replaces the
refusal). The text of a stamped title still passes the reader's guards (one line,
bounded, no key, no provider dump). A phrase of the catalog quoted in a message that
carries no stamp changes nothing. The stamp is written only by the CLI: it is read on the
six refusal codes alone (one list shared by the producer and the reader), it is exactly the
boolean `true` on the local envelope (it is not a control field copied from `details`), a
`details` object that came from a Console response never carries it (`CloudAuthError`
drops it), and the Bases adapter keeps the shared projection's title when the stamp is
present. The Library conflict is the one adapter that keeps the Console's own words: when
this side has no copy sentence for the reason (`libraryConflictCopy` returns no `message`;
that is every reason outside `stale_base`, `unchanged`, `slug_taken_in_org`,
`slug_taken_in_project`, `slug_reserved`, `proposal_closed`, `not_published`,
`agent_out_of_scope`, `no_installation`, `same_installation`, `not_accepting`,
`too_many_open`, `not_pending` and `not_open`, a reason
of the shared catalog such as `slug_unavailable` included) and the sanitized Console message
is usable, the title is the Console's, and the stamp does not travel with that envelope, so the
gateway reads it exactly as it always did. When the reason has a copy sentence the title is
the CLI's own and the stamp stays; when the Console message is not usable the title is the
shared projection's and the stamp stays. The wrappers that rebuild a
`CloudAuthError` keep `consoleNamedReason` and `consoleCode`. The message of the HTTP
response is never the title of a STAMPED refusal, nor a source of its issues, nor a
reason to omit its marker (a response message can start with any prefix the local
sanitizer trusts, "Console request failed." included). The one place where the
Console's words are the title is the Library CONFLICT with no copy sentence on this
side, described above, and that refusal carries no stamp.
The issues carry the field (next to the structured issues the response carried)
and the next step names the example or the role. An
error built on this machine (no HTTP status) is never presented as a Console
refusal. A Console that names no reason keeps exactly today's copy (the catalog copy, or the
sanitized PAYLOAD_INVALID message); a
Console that already sends `details.reason` (such as `missing_scope`) gets the
reason added to the message from the first install.

The diagnostic context MUST retain the operation, provider console, the cloud
code and a valid HTTP status when supplied. A nested ContractError MAY retain
its already normalized cause and allowlisted context. Nested CloudAuthErrors
MUST be normalized through this same catalog boundary with a finite depth and
cycle guard. Untyped network/fetch causes have no public provenance in this
contract and MUST use the opaque marker; this projection does not claim to
preserve their full internal cause chain.

Only the local TurnRefusalError class authorizes refusalReason, jobId and
ownerPrincipal controls. A remote ACTOR_UNKNOWN with lookalike details MUST
keep the local catalog copy and MUST NOT introduce those controls or text
through cause. PAYLOAD_INVALID path redaction MUST apply equally to message,
cause and validation issues.

Recognized auth/publish errors include:

- `AUTH_REQUIRED`
- `AUTH_PENDING`
- `AUTH_EXPIRED`
- `INSTALLATION_REVOKED`
- `ORG_ACCESS_DENIED`
- `PROJECT_ACCESS_DENIED`
- `PUBLISH_NOT_ALLOWED`
- `PAYLOAD_INVALID`
- `CONSOLE_PAYMENT_REQUIRED` — the Console answered HTTP 402: a plan, payment or project limit, never an input error. The status decides it, BEFORE the body is read, on every Console path (the JSON client, the byte reads, the OAuth device endpoint and the authority reader), and the error is built from local data only: code, message and exit are the catalog's, so a body that is cut, empty or not JSON changes nothing. Of the body at most one TOKEN is kept: its code (`error.code`, `code` or a string `error`), and only when it equals an entry of a fixed local list (today `cloud_credits_insufficient`, kept as `consoleCode` `CLOUD_CREDITS_INSUFFICIENT` so `ravi cloud` still answers with its credits refusal and top-up action). Prose, `message`, `issues`, `error_description`, a `requestId` and the `Retry-After` header are never copied (no `retryAfterMs`), so no Console text reaches the message, the log or the envelope; a body naming another code on a 402 changes nothing. A body that names `CONSOLE_PAYMENT_REQUIRED` on another status is an unknown code and the status decides (429 stays `RATE_LIMITED`, 503 stays `SERVER_UNAVAILABLE`). The 402 does not carry the Console refusal projection (`consoleRefusal`). Not retryable; a refresh that meets a 402 keeps the login and reports no login loss. The suggested action points the operator to the Console and never says to correct the command input. Pages does not reclassify it by its text. Any other 4xx without a Console code of its own is mapped by its status (see the status table of the client) and stays `PAYLOAD_INVALID` when none applies; the Ravi Link client keeps its own status table.
- `RATE_LIMITED`
- `SERVER_UNAVAILABLE`
- `CONSOLE_REQUEST_TIMEOUT` and `CONSOLE_REQUEST_CANCELLED` — THIS process stopped waiting: its own local deadline elapsed (`FetchTimeoutError`, the default is 30 s per call), or its caller cancelled (an `AbortError` from the caller's own signal). They are made only on this machine, by `ConsoleRequestInterruptedError`; a Console body that names either code is an unknown code (the fallback decides), and the contract trusts the class, never a field of a response. Neither says the Console is down: that stays `SERVER_UNAVAILABLE` (connection refused, HTTP 5xx, a refused upload). `mayHaveRun` says whether the request changes state: a `GET`/`HEAD` that stopped waiting changed nothing (`mayHaveRun: false`, retryable); a request that changes state may have been received and finished by the Console (`mayHaveRun: true`, `retryable: false`, `transient: true`), and the suggested action says to read the state before repeating it. A mutation is never retried automatically on these codes. The exception is a request whose own contract is to be repeated: the login `exchange` stays `retryable: true` after a timeout (the login poll keeps its token and repeats only the exchange) and its suggested action says it is safe to repeat; that flag is set per call by the client, never by a response. The refresh is NOT an exception and is never repeated by the code: the Console rotates the refresh token on every use, so a refresh that timed out may have rotated it, and repeating it after the Console's reuse window can revoke the login. The refresh only happens after the Console refused the access token, so the command that needed it did not run: its interruption carries `purpose: login_refresh`, `mayHaveRun: false` (about the command), words of its own ("login renewal") and a suggested action that is `ravi login` (not a blind repeat: `retryable: false`). A renewal that did not finish is remembered (a hash of the refresh token and the time, `cloud-auth/refresh-uncertain.json`, shared by every local process), and that refresh token is NOT sent again, by any queue, command or process, for as long as it is the saved login: the Console rotates it on every use and what it does with the old one afterwards (it answers `AUTH_PENDING` within 2 minutes of the rotation and revokes the login after that) cannot be told from here, so no wait is safe and there is none. The renewal that is not sent is an interruption of its own (`deferred`, nothing sent, `mayHaveRun: false`, `retryable: false`, the words "login renewal is not sent again"), and every consumer says the same thing: the command did not run, the saved login is not renewed again, and a new login is needed. That is a lost login for the owner (see Lost Login Notice): the renewal that did not finish writes the same `login-lost.json` record (code `CONSOLE_REQUEST_TIMEOUT`, the account, no token; one loss, one notice, also when the refused request is sent again), the daemon sweep tells the owner in the chat once with the device-login approval link (no terminal needed; `ravi login` stays as the terminal way), and any new login removes the record. The record is for the account that matters, one episode at a time: the same account keeps its one record, the loss of another account replaces it, a logout (or any removal of a login) removes the record that names that account, and the sweep ends a record of an unfinished renewal whose account is no longer the saved login without a notice (a refusal that deleted its login keeps its notice: that account really has to log in again). An approval for a loss that another episode replaced stores nothing. An approval stored WITHOUT becoming the active login (another account is active) does not choose the install project default the active account's agents fall back to. Every write of a saved login (a login, a renewal, an approval) takes the store lock (`<state>/cloud-auth/store.lock`, a kernel `flock` taken through `bun:ffi`), and so does every removal of one (a logout): the decision of which login is active and the move of the pointer happen under it, so two processes cannot decide on the same pointer and then both move it. The lock is the kernel's: nobody breaks it, replaces it by age, or looks at a pid, a start time or an owner file to decide that a holder is gone. The kernel frees it when the last descriptor of the open file description is closed, so a holder that dies frees it at once and one that is suspended keeps it for as long as it lives. A holder only ever closes its own descriptor (never an unlock), so a secret-store helper that inherited it keeps the lock after the holder is gone. A write waits up to 10 s for the lock; if it cannot take it, NOTHING is stored (no login, no activation, no change of the loss record) and it fails with a retryable error, so a login or an approval is never reported as done when it is not and never crosses another writer. The approval of a restored login checks inside that exclusion that the loss it was approved for is still the recorded one. Every removal of a saved login (a logout, a removal for one account, the removal of a login a refusal was about) and the migration of a legacy store take the same lock: without it nothing is removed (a retryable error naming the holder's pid, the logins untouched; the migration is left for the next call), so a logout or a change of account never crosses a writer that is in the middle of its work. The removal of a login a refusal was about is made only when the saved login still holds the refused token, decided inside the lock. If the store stayed busy for the whole wait the refused login is still the saved one and nothing replaced it: its loss notice is still recorded (only a login that really replaced it suppresses the notice). A secret store (the macOS keychain or Secret Service, both opt-in; the default is the file store) is written INSIDE the lock, by a helper the lock holder waits for: a prompt it shows can stay open for as long as the person takes, and the 10 s limit is how long EACH competitor waits (it then fails with the retryable error, nothing written), not a limit on the holder. A write the secret store refuses (the prompt is cancelled, the store is unavailable) is stored in the file store instead and that login is the saved one: a read takes the newer of the secret store's and the file store's copy by `updatedAt`, and a removal clears both. If the holder dies while its helper waits on the prompt, the helper outlives it and would store its payload later over a newer login: the helper is started with the descriptor of the lock as its descriptor 3, so the lock stays held by the open file description for as long as the helper lives, through any prompt, and the kernel frees it the moment the helper ends. NO process is ever signalled because of it, and nothing about pids, names, times or a list of processes is used: a competitor only fails to take the lock, waits its limit and fails with the retryable error. The helper's late answer lands on the login its holder meant to store, with nothing newer written over it, because nobody writes while the helper lives. A real refusal of the secret store falls back to the file store and is logged. A file copy of a secret-store login is read only when it is not dated more than 10 minutes in the future (a copy a write of this machine made); a process of the same user that can write the state directory can also write the secret store, so this is a guard, not a boundary. It depends on the local clock: a fallback copy written while the clock ran more than 10 minutes ahead is ignored once the clock is set back, and the older secret-store item is read (the renewed token is then not used; a new login is the way out). The lock file carries the pid of the last holder only to name it in the retryable error (a helper may be the one that still holds it). Declared: the guarantee holds for a helper that keeps the descriptors it inherits; the macOS `security` was observed to (idle interactive mode, no credential), the Linux `secret-tool` is observed in CI against a real Secret Service (`secret-service.real.test.ts`, run by `scripts/verify-real-secret-service.sh`: the inherited descriptor stays open while a write is pending), and a helper that closes descriptor 3 early frees the lock early (invisible). Where no `flock` can be loaded (no libc found by `bun:ffi`), changes to the saved logins are not serialized between processes and the log says so (declared). The macOS `add-generic-password` write itself was not exercised (it would touch the personal keychain). The file copy a refused write left is removed when the secret store later accepts a write (it is a fallback, not a second home), and a logout the secret store refuses (its prompt cancelled) removes nothing and fails with the retryable error, so a half logout is never brought back by a later read. The helper receives the payload in its arguments (the keychain) or on its input (Secret Service) exactly as before: nothing between this process and the helper repeats it. The wait is synchronous (up to 10 s, and only while some process or helper still holds the lock), so a process that waits is not serving anything else meanwhile. The wait length can be changed by `RAVI_CLOUD_AUTH_LOCK_WAIT_MS`, read from the environment also in production (declared: a process of the same user already controls its own environment), so a process that waits is not serving anything else meanwhile. A wait for a new login that was approved by another account stores nothing, as before. A login another process stored while the renewal waited is used as it is, and neither the old token nor a loss is recorded for it; a loss recorded just before such a login was stored is taken back. A 401 whose body does not come inside the wait is treated as the expired access it almost always is (`AUTH_EXPIRED`): the renewal runs in the same attempt exactly as if the body had arrived, and the work that was refused is neither repeated blindly nor counted against its attempts; a 429 or 5xx keeps the failure its status says. What the memory covers is a renewal that ran out of time or was cancelled. A renewal that ends in an HTTP 5xx, a cut connection or a 409 `AUTH_PENDING` while the saved login still has the same token is NOT remembered here (it was not before this contract either): the next scheduled attempt sends that token again. The memory keeps one entry per saved login, whatever its age, and no entry is dropped for the arrival of others (only the entries of refresh tokens that no saved login holds any more are removed, and nothing is dropped when the saved logins cannot be listed, so a full file of 4096 entries takes no new one: it is held in this process only and logged); a write that does not reach the file is logged, and holds in this process only. The memory of a renewal is cleared when it finishes; a login replaced by `ravi login` or by another process is a different refresh token and is used (renewing only when its own access token is refused). A renewal the Console answered with a new login whose STORING failed (the store lock did not come in its wait, the approval it belonged to ended, a write error) is the same fact: the token it rotated away is remembered as above, so nothing sends it again, and the new login is kept in this process only (never on disk). The next try in this process stores it, but only while the saved login still holds the rotated-away token: a logout, another account or a newer login of the same account drops it and nothing is written over that login. If the process ends first, the next holder of the old token is held back and the loss is recorded for the owner as above. The kept renewal is stored by the writer of the store with the check that the saved login is still the one it renews run INSIDE the store lock (a logout or another login between the look and the write is never written over). The check is handed to the writer as the `validate` option of `writeCloudCredentials` and runs inside the lock whatever function the writer is: a wrapper that forwards its options (the daemon's authority reader, the identity link, the connector sessions and the credentials link intake, which hands the store's own functions) is checked inside the lock; a writer that does not forward them gets the check just before the write, outside any lock (a declared limit; test doubles only). The file of held renewals and the record of a lost login are read, decided and written under the same store lock as the saved logins (the daemon sweep's cleanup of a notice removes only the episode it read, as one step). When the lock does not come within its wait, an operation that could shrink what another writer protects does NOT touch the files: a mark or a notice is not removed (held a little longer, never released early); a new mark is still written, additively (no pruning, so no mark another writer protects is dropped), because a mark that does not reach the disk is a token another process sends again; recording a loss notice, which only adds, still runs. A loss that names no account never replaces the notice of a named account (recording), and a login stored with no account clears only a notice that names nobody (clearing). When the file of held renewals cannot be read, saving one account repairs it WITHOUT releasing the held renewal of the other saved logins when they can be listed (the file store): each of them stays held until its own new login; with a keychain or Secret Service they cannot be listed and the unreadable file is dropped (declared). ROLLBACK: a version without this memory does not consult it before sending a saved token, so a machine that recorded a held renewal (a non-empty `refresh-uncertain.json`) must have the affected login replaced (`ravi login`) BEFORE older processes renew on it; keeping the file does not enforce the hold on an older version, and a resend cannot be undone by upgrading again. The sync and trace outboxes keep their batches while they wait for that login: the batch stays `failed` with the same ids (every item of a trace-export lease, not only the first one that met the wall), the attempt the lease took is given back, only for the rows still leased under that very lease (a reservation that ran out and was taken by another sender, or a row another sender acked, is not touched), it never goes to the dead letters for this reason (not even on its last attempt), and the next look is five minutes off; they are sent once after the new login. A renewal that did not finish never counts as an unreachable Console for a fallback (Library cache, local Knowledge): its words and `ravi login` reach the person. A request whose time budget was already spent is not sent at all (`beforeSend`, `mayHaveRun: false`; only that request: earlier steps of the command may have run). The local deadline and the caller's signal cover the whole exchange, the reading of the response body included (for a JSON answer; a download read by `requestBytes` gets the deadline per chunk, so one that keeps arriving never times out and one that stalls does), so a response that sends its headers and then stalls ends in the same interruption; a caller signal reaches the classifier as a cancel whatever reason it carried, and an already aborted signal sends nothing (`mayHaveRun: false`, `beforeSend`, words "cancelled before it was sent"). A cancel is the caller's decision and is never `retryable`; the first of the caller's signal and the local deadline to end the wait decides which code it is, whatever reason the signal carried (including `AbortSignal.timeout`). What a wait that ended may have run is set per call, not by the verb: a query sent as POST (`pages read`, Knowledge search and read, `pages access` listing, Bases row/aggregate/view/chart queries, Library theme and widget checks, the theme-pointer plan (`dryRun`)) declares `readOnly` and says nothing ran (`mayHaveRun: false`, retryable); a POST that is not declared is a change. Over the remote CLI `mayHaveRun` keeps `false`, `true` and absent apart on a transient failure. Consumers that decide by code treat the timeout of a request that changed nothing like an unreachable Console (Library cache, local Knowledge: `isReadTimeout`); a Knowledge proposal or any other write that stopped waiting is reported as the uncertain write it is, never as `KNOWLEDGE_CONSOLE_UNAVAILABLE`, the sync and trace outboxes declare their idempotent uploads repeatable (a timeout leaves the batch `failed` with backoff, not dead), and in a provider sandbox a wait that ends in an abort stays `HOST_UNREACHABLE`. `CONSOLE_REQUEST_CANCELLED` and the `signal` option exist for a caller that cancels (the gateway); no production caller passes one yet. The public message and the cause are fixed words and numbers made here (method, deadline), never provider text; the diagnostic cause names the local deadline or the caller's cancel, not `[redacted:provider.body]`. Pattern: a local deadline that fires on an operation the remote side may complete is an uncertain result, not an outage; a code that says "unavailable" for it invites a blind retry of an operation that already ran.
- `HOST_UNREACHABLE` — Console HTTPS failed from a provider sandbox. The host CLI can still reach Console. This is not a generic Console outage and MUST NOT be inferred from unused runtime providers such as `pi`.

Human output SHOULD show the next useful action. JSON output MUST include the
safe error code.

## Acceptance Criteria

- `ravi login` can link a local CLI without storing provider or browser secrets.
- `ravi login` polling retries rate limits and temporary Console outages on the
  same device code, and still fails closed on timeout and non-retryable auth
  errors.
- `ravi login` human output and `--json` expose
  `https://<console>/cli/authorize?user_code=<CODE>` as the URL to open whenever
  a device `user_code` exists. The bare `/cli/authorize` URL is never the link
  to follow.
- `ravi login --help` identifies the Console contract and default, does not
  expose `--endpoint`, and the root command does not expose a product-linking
  command.
- `ravi whoami --json` returns the linked user, organization, Console URL, local
  installation id, scopes, and expiry metadata without exposing tokens.
- `ravi logout` deletes local credentials and asks Console to revoke the session
  when possible.
- `ravi artifacts publish --json` sends a manifest and handles auth refresh.
- Local artifact creation and versioning continue to work offline.
