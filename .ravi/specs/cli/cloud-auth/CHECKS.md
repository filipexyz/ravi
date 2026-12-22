# Cloud Auth / CHECKS

## Static Checks

- CLI code contains no WorkOS client secret.
- CLI code contains no Ravi Cloud server secret.
- JSON output does not print access tokens or refresh tokens.
- CloudAuthError projection uses normalized catalog/local reasons in both
  message and cause, marking opaque provider text as [redacted:provider.body].
  Run bun test src/cloud-auth/errors.test.ts for all catalog codes, local
  validation path redaction, typed nested causes, depth/cycle bounds, and
  gateway/SDK propagation without provider bodies or PII.
- A Console refusal keeps its reason without lifting the redaction:
  `bun test src/cli/console-refusal.test.ts` proves that only a reason of the
  catalog, a listed field and a listed role cross (a key-shaped, hex, injected,
  prototype-named or unknown reason drops the refusal; an unlisted field or role
  is omitted; the example is Ravi's, whatever the Console sends), that the cause
  ends with [redacted:provider.body] even when the response carried no message
  of its own, that a message starting like a local validation is neither title,
  issue nor cause, that structured issues still arrive, through the real client,
  that a local error (no HTTP status) never reads as "Console refused it", that
  a code outside the list and a nested cause keep the catalog copy, and that a
  missing, a hidden and a forbidden project read as one sentence. Mutants that
  die: reason catalog replaced by a shape, field list replaced by a shape, the
  example taken from the Console, the marker lifted for a projected refusal,
  issues inferred from the response message, the response message as the title
  of a stamped refusal, and the project copies split again, and treating an unknown reason as a local
  validation. A refusal is proved through the real client
  and the gateway for the six refusal codes x 3 places x 8 reason shapes (a hyphen,
  camelCase, 64 and 65 characters, 129 letters outside the BMP, 300 characters, a
  catalog reason) x with/without a message x with/without a structured issue x 3
  client methods (1,728 responses, the authority document 404 included): the title is the same before and after
  the gateway, the structured issue sits beside it and never replaces it, the
  marker is present and nothing of the message or the reason is echoed. A phrase
  of the catalog quoted in a message with no stamp, a stamped envelope whose text
  carries a key, a dump or several lines, and a local error (no status) keep their
  own behavior. Mutants that die: stamp not set, stamp ignored by the reader,
  reader without the text guards, sign of a named reason read in one place only,
  a length cap on the reason, the stamp read or relayed on a code outside the six,
  the stamp kept as a control field or on a non-`true` value, the wrappers
  (`withTurnLinkFlow`, `withImportProgress`) dropping `consoleNamedReason` or
  `consoleCode` (each field has its own test), the Bases adapter putting the HTTP
  message back as the title of a stamped refusal, the Library conflict (the one case
  where the title is the Console's words, with no copy sentence on this side) carrying
  the stamp, and a `details` of a Console response carrying the stamp. Surviving by design: none known.
- A real local TurnRefusalError keeps its refusal reason and job identity;
  a remote ACTOR_UNKNOWN with forged local-looking details exposes neither
  those controls nor its source text in cause.
- File credential fallback is written with current-user-only permissions
  (`0600` file, `0700` directories) under
  `~/.ravi/cloud-auth/users/<consoleUserId>/`.
- `active.json` points at the active `consoleUserId`.
- `ravi logout` removes the login it logged out and every saved login of that account, never another account's; it does not report success with a login of that account still saved (busy store, a removal the secret store refuses, a renewal another process stored meanwhile: a retryable error or the removal of that renewal too).
- `ravi login --help` exposes `--console <url>` with
  `https://console.ravi.bot` as the default.
- `ravi login --help` does not expose `--endpoint`.
- Root help exposes ambient `ravi link` / `ravi unlink` (the message author
  approves a Console link in the browser; see `cli/ravi-link`) and MUST NOT
  expose product-specific installation enrollment or `--endpoint`.
- Stored credentials carry the Console's `localInstallation.id` as
  `installationId`; a stored local id is replaced after the next `/me`.
- Default secret backend is the portable file store. Keychain is optional
  and never required.
- No remote-login discovery, post-login provider, or remote installation
  credential module is present in the root auth implementation.
- Login polling retries `AUTH_PENDING`, `RATE_LIMITED`, and `SERVER_UNAVAILABLE`
  on the same device code until the timeout, and does not retry other auth
  errors or auth misconfiguration (`invalid_client`, missing client/endpoint).
- In provider mode, a Console exchange retry reuses the provider token and does
  not poll the provider again with the consumed device code.

## Login Smoke

```bash
ravi login --console https://console.ravi.bot
ravi whoami --json
```

Expected:

- auth completes through browser/device flow;
- the printed Verification URL and JSON `auth.authorizationUrl` /
  `auth.verificationUriComplete` include `?user_code=<issued-code>`;
- the bare `/cli/authorize` URL is never presented as the link to open;
- `whoami` returns user, organization, installation, scopes, and expiry;
- no raw token appears in stdout/stderr.

## Offline Artifact Smoke

```bash
ravi artifacts create --path /tmp/example.txt --json
ravi artifacts versions <artifact-id> --json
```

Expected:

- local artifact commands continue to work without cloud login.

## Publish Smoke

```bash
ravi artifacts publish <artifact-id> --project <project> --visibility private --json
```

Expected:

- CLI refreshes credentials if needed;
- manifest is sent with relative asset paths;
- response includes cloud artifact id and version id;
- safe server errors retain stable codes.

- `src/runtime/runtime-request-context.test.ts` verifies human work handoffs use the original contact for Bases/access and do not become personal connector consent; notifications remain agent turns.

## One Refresh Per Machine

- `src/cloud-auth/refresh-race.test.ts` runs six real processes holding the same
  login against a Console that rotates and revokes like the real one: the
  Console sees one refresh, the session is not revoked, all six end with the
  same login, and the lock file is gone.
- A holder with an old token adopts the newer stored login without calling the
  Console; a refusal never deletes a newer login stored meanwhile; a lost login
  is deleted, recorded without token material, not retryable, and names
  `ravi login`; a new login removes the record; the race answer is retryable.
- `src/signals/watch/cloud-login-owner-alert.test.ts`: one notice per loss, a
  new loss after a new login is told again, an unconfirmed delivery is retried,
  the owner's next chat is tried, a dry run sends nothing.
- `src/cloud-auth/refresh-race.test.ts`: two holders refused in turn keep one
  loss record (same id), with the user id.
- `src/cloud-auth/refresh-lock.test.ts`: a live holder refreshing longer than
  the stale limit keeps the lock (the heartbeat touches it).
- `src/cloud-auth/chat-relogin.test.ts`: the same account restores the login,
  another account stores nothing, an unapproved link expires, no Console address
  gives no link.
- `src/signals/watch/cloud-login-owner-alert.test.ts`: the notice carries the
  approval link and no terminal; a pending link blocks a second one; the owner
  hears the outcome; after a wrong account a new link goes out an hour later.
- `src/cloud-auth/chat-relogin.test.ts`: a loss record with no account gets no
  link; a Console refusal that is not the account check is `failed`, not
  `wrong_account`.
- `src/signals/watch/cloud-login-owner-alert.test.ts`: with the approval still
  pending (a restarted daemon), a new link goes out once the first link's
  validity plus the margin has passed.
- `src/cloud-auth/refresh-race.test.ts`: a stored login remembers its account;
  a loss of a login stored without identity names the last known account.
- `src/cloud-auth/chat-relogin.test.ts`: a restarted daemon resumes the pending
  approval with the saved device login and restores the login; an expired or
  foreign pending approval is not resumed.
- `src/signals/watch/cloud-login-owner-alert.test.ts`: after a restart the sweep
  waits on the sent link, sends no second link, and tells the owner the outcome.
- `src/cloud-auth/client.test.ts`: a Console HTTP 402 is `CONSOLE_PAYMENT_REQUIRED` for six bodies (plain text, empty,
  a message with a `requestId` and a `Retry-After`, issues and a description, `PAYLOAD_INVALID` and `RATE_LIMITED` in
  the body); the local message is the only text, and `issues`, `requestId`, `retryAfterMs` and `consoleCode` are absent
  and `toJSON()` holds no marker. A 402 with `cloud_credits_insufficient` (CLI envelope and operations form) keeps
  `consoleCode` `CLOUD_CREDITS_INSUFFICIENT` and `ravi cloud` answers `CLOUD_CREDITS_INSUFFICIENT` with exit 3; any
  other code value is ignored. A 402 whose body is cut after the headers is the same error on the JSON, byte and OAuth
  paths. A body naming the code on 429/503/400/403 is ignored (the status decides, and the retry is unchanged). A
  refresh that meets a 402 deletes nothing and reports no lost login. Mutants that drop the 402 check of any path, that
  pass the token through unchecked or that drop it fail.
- `src/cloud-auth/authority-reader.test.ts`: a 402 fails the read with the local message and no body marker in the
  status (the same string the log line prints); a 402 whose body is cut is still `CONSOLE_PAYMENT_REQUIRED`, not
  `UNEXPECTED`.
- `src/cli/commands/pages.test.ts`: a 402 whose text says "site not found" stays `CONSOLE_PAYMENT_REQUIRED`, not
  `SITE_NOT_FOUND`; a mutant that drops the guard fails.
- `src/cloud-auth/errors.test.ts`: the public message is stable, not retryable, the suggested action points the operator
  to the Console and never says to correct the input; a mutant that restores that action fails.
- `src/utils/fetch-timeout.test.ts`: a slower server rejects with `FetchTimeoutError` (`timeoutMs`, name `TimeoutError`);
  a caller abort stays an `AbortError`, never a timeout; an already aborted signal sends nothing; a mutant that reports a
  caller abort as a timeout fails.
- `src/artifacts/publish-timeout.test.ts` (real HTTP server that applies the publish and answers late, real
  `ConsoleApiClient`): the slow accepted mutation is `CONSOLE_REQUEST_TIMEOUT` with `mayHaveRun: true`, `retryable:
  false`, the Console hit exactly once and the change applied; the contract envelope has `transient`, `mayHaveRun`, a
  read-the-state suggested action and a cause naming the local deadline, with no token, no provider text and no
  `[redacted:provider.body]`; only the publish call gets the longer wait (the other calls carry no per-call deadline) and
  a slow upload-session still times out at the default; the wait is capped by what is left of the caller's budget; a
  spent budget sends nothing (`beforeSend`, `mayHaveRun: false`); a caller cancel is `CONSOLE_REQUEST_CANCELLED`; HTTP
  503 and a closed port stay `SERVER_UNAVAILABLE` (retryable, no `mayHaveRun`); a timed-out read is repeatable
  (`mayHaveRun: false`); a login exchange that times out stays retryable and says it is safe to repeat, while a refresh and a logout do not; a body naming a local code does not make it. A mutant that sends the timeout to
  `SERVER_UNAVAILABLE` fails four of them.
- `src/artifacts/publish-timeout.test.ts` (more): headers and a first chunk at once with the rest stalled ends at the deadline, one POST, `mayHaveRun: true`; a cancel after the headers (reason of its own) is `CONSOLE_REQUEST_CANCELLED`; an already aborted signal sends nothing; a body that finishes inside the deadline succeeds; a query sent as POST declares `readOnly` and a plain POST does not; the remote CLI keeps `mayHaveRun` false, true and absent apart (round trip from the local contract); a read that timed out still answers from the Library cache and local Knowledge, a cancel does not, and a provider sandbox keeps `HOST_UNREACHABLE`.
- `src/sync/console-bridge-timeout.test.ts` (real HTTP Console that applies the upload and answers late, real `ConsoleApiClient`): a timed-out sync batch and a timed-out trace export stay `failed` with their ids and a retry time in the future, and after the backoff are delivered once (the Console stores each id once); a plain POST of the same client is not repeatable. Without the repeatable declaration both flows send the batch to `dead`.
- `src/cli/commands/pages.test.ts`: the publish wait counts from the start of the command (70 s spent leaves 95 s), the final publish is not sent when under 5 s are left, is sent at exactly 5 s and not at 4.999 s.
- `src/pages/read.test.ts`: a `pages read` that timed out reports `mayHaveRun: false` and is repeatable.
- `src/sync/console-bridge-timeout.test.ts` (login renewal): an upload refused with 401 `AUTH_EXPIRED` followed by a renewal slower than the deadline leaves the sync batch and the trace export `failed` with backoff (never `dead`), with one refused upload and one renewal per attempt (nothing repeated inside the attempt) and nothing stored; after the backoff the same batch is delivered once.
- `src/artifacts/publish-timeout.test.ts`: a timed-out refresh is `purpose: login_refresh`, `mayHaveRun: false`, not `repeatable`, not `retryable`, with words about the login renewal and `ravi login`, never `ravi pages published`.
- `src/utils/fetch-timeout.test.ts`: a body that keeps arriving but is slower in total than the deadline fails in total mode and is delivered whole in idle mode; a body that stalls ends in idle mode too; 204, 205 and 304 pass through with their headers.
- `src/access/client.test.ts`, `src/bases/client.test.ts`, `src/library/client-interruptions.test.ts`, `src/knowledge/client.test.ts`: a wait that ended on a query sent as POST (access listing; row, aggregate, view and chart queries; theme and widget checks; Knowledge search) says `mayHaveRun: false`, is retryable and counts as an unreachable Console for the fallbacks; the writes of the same clients (grant revoke, row create, reply pull, Knowledge proposal) stay `mayHaveRun: true` and non-retryable, and the proposal reaches the contract as `CONSOLE_REQUEST_TIMEOUT`, not `KNOWLEDGE_CONSOLE_UNAVAILABLE`.
- `src/artifacts/publish-timeout.test.ts`: an already aborted signal is `mayHaveRun: false`, `beforeSend`, not retryable, with a suggested action that does not offer a repeat; a cancel after the send keeps `mayHaveRun: true`; a caller `AbortSignal.timeout` shorter than the deadline is the cancel and a shorter deadline is the timeout; the agent text names only the request that failed (`false`), warns on `true`, and does not say "did not run" when the field is absent.
- `src/sync/console-bridge-timeout.test.ts` (both queues, many passes): with the access refused and the renewal slower than the deadline, the trace export and then the sync batch in the same pass send ONE renewal (the second queue gets the `deferred` interruption, nothing sent, both batches `failed`, nothing stored); ten further passes, far beyond the 2 minutes the Console allows for a reused refresh token, send NO renewal and spend no attempt (still `failed`, attempt count not above 1); a batch already on its seventh attempt stays `failed` with seven, never `dead`; after a new saved login (a different refresh token) the same ids are delivered once and the renewal count stays 1. The memory holds for one refresh token only. After the first renewal that did not finish `login-lost.json` exists (`CONSOLE_REQUEST_TIMEOUT`, the account), the daemon sweep sends the owner the approval link (no terminal, no `ravi login` in the text), and a trace-export lease of three items (the last on its seventh attempt) leaves all three `failed` with their attempts untouched across four passes, then delivers all three after the new login. `src/cloud-auth/refresh-race.test.ts`: a slow renewal against the real store records one loss with the account and no token, the second attempt is `deferred` and the Console sees one request, a new login removes the loss; a login stored while the renewal waited is returned with no record of the old token and no loss. `src/cli/commands/bases.test.ts`: a wait for a new login says where the import stopped (batch, of how many), how many rows the earlier batches created and kept, that the failed batch was not applied, the login first and the re-run after it, and never "the command did not run"; any other batch failure keeps the re-run advice. `src/cloud-auth/refresh-race.test.ts`: account B's loss ends with B's logout and A's own renewal then records A's loss; a different account's record is replaced and the same account keeps one; a login stored for another account while A waits leaves no record for A; forty renewals of other tokens do not drop a saved login's entry and a new process (no memory) still holds it; 31, 32 and 33 entries without a list of saved logins are all kept. `src/signals/watch/cloud-login-owner-alert.test.ts`: an unfinished-renewal record whose account is not the saved one ends with no notice and no link, the same account notified with the unfinished-renewal text, a refusal that deleted its login keeps its notice with another account saved. `src/cloud-auth/chat-relogin.test.ts`: an approval for a replaced loss stores nothing. `src/cloud-auth/refresh-race.test.ts` (two real processes, a barrier file between the activation decision and the pointer write, no timing of the window involved): account B saved by another process while account A's approval is held at the barrier waits for A's write to finish (it cannot finish before the barrier is released), B ends as the active login and A is stored, not active; without the store lock the same test fails. Observable synchronization (files written by the child processes, bounded waits, children killed in `afterEach`): a plain login that cannot get the lock within a short wait stores nothing and says "Try again", then works once the holder is done; a holder killed with SIGKILL while it holds the lock is broken at once and the next writer takes over; a holder suspended past the break of its lock does not move the pointer and does not remove its successor's lock. The renewal write is outside the refusal handler (a store failure deletes nothing and records no loss); a late refusal for an account that is no longer the saved one records nothing; saved logins keep their entries at 255, 256 and 257; the import's words count batches from one at the first, second and third batch; a remote wait for a new login keeps the local login step. The lock itself: a holder that is dead is broken at once (no wait); a live one is kept (the write does not store and the loss record stays), an ancient one is stale, an ownerless one is broken after a moment; a holder that lost its lock to a break does not remove the successor's; with a single account whose login was removed by a refusal, an approval that cannot take the lock does not store, does not clear the loss, can be tried again after the lock is released, and then leaves the right account active. `src/sync/console-bridge-timeout.test.ts`: a failure of a lease that ran out changes neither a row another sender acked nor a row under another lease (and works under its own lease); uploads, renewals and stored ids are counted apart over ten passes (uploads refused each pass, one renewal, nothing stored). `src/cli/commands/sync.test.ts`, `src/cli/remote-gateway.test.ts`: the plain terminal text tells ran, did not run and not known apart.
- `src/knowledge/client.test.ts`: a proposal or a search refused with 401 whose renewal does not finish reaches the contract as `CONSOLE_REQUEST_TIMEOUT` with the words of the renewal and `ravi login`, never as `KNOWLEDGE_CONSOLE_UNAVAILABLE`; what the terminal prints (not only the envelope) names `ravi login` and does not say "retry the command"; asking again with the same saved login sends no second renewal (one refresh request in all) and prints the same next step.
- `src/cloud-auth/refresh-race.test.ts` (N9, a real process holding the store lock): a renewal the Console already rotated whose storing cannot take the lock in its wait sends the old token ONCE, stores nothing, fails retryable, and the old token is held back (also while the lock is still held); once the holder is gone the next try stores the new login with no second request, the old token no longer held and no loss recorded; after a restart (nothing in memory) the old token is still not sent and the owner's loss is recorded; if another account (or a newer login of the account) is saved meanwhile, the kept renewal is dropped and nothing is written over that login.
- `src/cloud-auth/refresh-race.test.ts` (B10, B5, B14, N8): a refusal of the login that was active when the renewal began removes it only if it still holds the refused token inside the store lock (a login of another account saved meanwhile stays, nothing is recorded); a full uncertain-renewal file (4096) with no list of saved logins keeps every entry and takes no new one (held in the process, reported); a 401 whose body does not come is the expired access it almost always is (`AUTH_EXPIRED`, the renewal runs in the same attempt), and on the renewal request itself it is a refused renewal: the saved login is removed and the loss is recorded (N18); a 503 keeps its status; the renewal of one account leaves another account's loss notice.
- `src/cloud-auth/refresh-race.test.ts` and `store-lock.test.ts` (B11, the kernel lock, real processes in an isolated state directory): a lock holder that is stopped (SIGSTOP) for good is not replaced, a writer waits its deadline and stores nothing, a logout and a removal by identity are refused with the logins untouched, and its death (even stopped) frees the lock at once, by the kernel, with no look at a pid or an owner file; six processes taking the lock back to back 40 times each never share it (a marker per critical section, no violation); a lock held by a descriptor a helper inherited stays held after its holder is gone and is free the moment the helper ends (a stand-in, the real Linux `secret-tool` in CI, the real macOS `security -i`); a release only closes the holder's own descriptor.
- `src/cloud-auth/refresh-race.test.ts` (secret store under the lock, with stand-ins for `security` and `secret-tool` found first on PATH, never the real ones): a write the store refuses is stored in the file store and read back as the saved login, a logout clears both; after a cancelled write the next try stores in the secret store again and the newest copy wins; a holder killed while its helper waits on a prompt: the next writers wait for it (nobody is signalled, the helper holds the lock it inherited) and nothing newer is written for its late answer to land on; a prompt that stays open keeps the lock and a competitor waits its limit and fails without writing.
- `src/sync/console-bridge-timeout.test.ts` (B14): a 401 whose body does not come renews and delivers the batch in the same attempt (one renewal, no attempt lost, no dead letter).
- `src/cloud-auth/refresh-race.test.ts`, `chat-relogin.test.ts`, `remote-gateway.test.ts`, `cloud-auth.test.ts`, `console-bridge-timeout.test.ts` (the CodeRabbit review of f1c86bb): a kept renewal whose predecessor was logged out between the look and the write is dropped and nothing is written; a refusal whose removal found the store busy still records the loss; a store holding a live lock makes the record of a loss and of a held renewal wait for it; an unreadable file of held renewals is repaired by saving another account while the first account's renewal stays held; a login with no user id is matched by its token; a partial import keeps its own guidance across the gateway; a chat approval stored without becoming active does not seed the project default; a 401 whose body does not come renews and delivers in the same attempt, also on the last attempt (no dead letter).
- `src/cloud-auth/refresh-race.test.ts` (the security review of 1fa4802): a `ravi logout` that completes between the look and the write of a kept renewal is not undone, in the file store and with a secret store, the stores read again (N16); a file copy of a secret-store login dated in the future never wins (N13). No helper registration, tombstone, owner file or sweep exists any more (N14, N15, N17 closed by design: the lock is the kernel's).
- `src/cloud-auth/refresh-race.test.ts` and `authority-reader.test.ts` (the security re-read of c6774e7, N16 second part): the check that a kept renewal still renews the saved login is handed to the writer as `options.validate` (the shape of `writeCloudCredentials`: credentials, env, options) and runs inside the store lock, whatever function the writer is; a wrapper that forwards the options (the daemon's authority reader, the identity link, the connector sessions, and the credentials link intake that hands the store's own functions) is checked inside the lock, a `ravi logout` that lands between the look and the write is not undone, and a legitimate renewal is still stored. The daemon's writer also repeats its "is this still the active login" look inside the lock, through the same check. Declared limit: a writer that does not forward the options gets the check just before the write, outside any lock (test doubles only).
- `src/cli/commands/cloud-auth.test.ts`, `refresh-race.test.ts`, `authority-reader.test.ts`, `chat-relogin.test.ts`, `src/sync/db.test.ts` (the re-reads of be5cf5f, security and correction): the kernel lock must load on linux and darwin (`store-lock.test.ts` fails there instead of skipping; the real macOS `security -i` evidence is local, `refresh-race.test.ts`, not CI); a failure of the store's writer after the Console accepted the renewal (busy store or a native EIO), at the first write and when the kept renewal is applied again, spends no attempt of the last-attempt batch in sync and in traces (7 and [7, 0], no dead letter, one renewal at the Console, delivery on recovery: CDX-B16); the logout command whose Console answers AUTH_EXPIRED while another account became active renews A without taking the active login, removes A and leaves B saved and active, with the revocation succeeding or failing, in a secret store (CDX-B17); a login that names no account id is told from another login by its `loginId` (minted by the real login, carried by every renewal, never by another login of the same machine; installation and `createdAt` do not tell logins apart: N28 of 890f06b) and e-mail: another login saved during its logout, with the Console answering AUTH_EXPIRED or unreachable, stays saved and active and is never renewed or logged out in its place, whether it has an id, none, or the logout's own login has none (CDX-N7, COR-N1 of 9d10010, the command with a simulated Console); a new login with no id and no e-mail that replaces one with neither is kept and the output says the local removal is incomplete, never "removed", with the remote revocation reported apart (SEG-N27); the same through the real `ravi logout` process: exit code 1 and `success: false` when incomplete, 0 when complete (N29); with logins made by the real `runLogin` against a simulated Console (no hand-written dates), B arriving while the logout request is out or while A's renewal is in flight, B with another e-mail, with neither, or with an id, A with none: B stays saved and selected, its session is never revoked and no logout request carries it (N28); a renewal of A saved by another process is removed with A when nothing but its `loginId` ties it to A; a renewal of the logged-out login saved meanwhile is removed with the network up or down; two logins with no id share the legacy slot: B takes it while A's renewal is in flight and the lookup of that slot is refused when the renewal is checked, so the renewal is kept in the process, never written over B, B stays in the secret store and active, with the revocation succeeding or failing (CDX-B19); B (with an id) saved first and A (no id) active, logging A out keeps B saved, never revoked, and selected afterwards, with the logout accepted or expired (R1); another e-mail on the login that arrives meanwhile keeps it (R2); a login saved before `loginId` existed whose renewal another process saves while the logout runs (the real `ravi whoami`, the Console telling the account and a new installation with the renewal or through `me`) is kept and selected and the command says `incomplete` with exit 1, its Console session never revoked; another account saved before this version and unchanged is not a renewal (removed, exit 0); a slot that cannot be read when the logout checks what is left is `incomplete` (`unconfirmed`); a secret store without a list of logins, a renewal of the old login saved in another slot and a third account that took the selection: the logout never says nothing is left (COR-N3); the slot of the account that the renewal learned changing its token: kept and said; the login's own legacy slot unreadable: an error, never a success (COR-N4); the logout that begins while a SEPARATE process holds the store lock between saving a renewal slot and moving the selection waits for the lock, reads the login after the move and never reports nothing left with the renewal saved (two real processes, SEG-N1 / CDX-B20); the file that names the selection unreadable at the start is an error and not "no login saved", and the error is a local one: through the real `ravi logout` process, text and JSON, a selection that does not parse or names nobody exits 1 with `CREDENTIALS_INVALID`, `retryable: false`, words that say the logout was not completed and nothing was removed or revoked, the next step `ravi login` then `ravi logout`, `provider: local`, no "Console service is unavailable" and no id, e-mail or token, with the saved login and its session intact, and `ravi login` followed by `ravi logout` recovers (the login saved before stays on the machine); a directory this user cannot open is not retryable with the access as the next step; the failure kinds that pass are retryable with local words (`errors.test.ts`, `storage.test.ts`); a genuine outage of the Console and the same codes made by a Console response keep the catalog words; the wrong mode keeps its behaviour (COR-N4 and N1 of 10f6a41); the logout whose store lock is held for the whole wait stops before it asks the Console (nothing revoked, nothing removed, a retryable local error, in process and through the real command), and once the lock is free the same logout reads the renewal whole and removes it (COR-N3 of 10f6a41); a login saved before `loginId` whose own renewal the Console refuses is removed by that refusal and the command says removed, exit 0, while another login that took its slot meanwhile is kept and said (COR-N1); in a secret store without a list, the renewal of a login with a `loginId` saved in another slot while a third account took the selection is never "nothing left" (incomplete, `may-be-renewal`), a login that did not move is removed with exit 0, and a slot that could not be read when the logout began is `unconfirmed` (CDX-B20 of 10f6a41, COR-N2); the login first stored in the file store (the secret store refused that write), learned as an account by a `whoami` and with a third account selected while the logout request is out: the promotion removes the legacy login from BOTH stores, so the logout says incomplete (`may-be-renewal`, exit 1) and the login under its account and the third account stay, with and without a `loginId`, with and without rotation; a stale file copy an older version left, with the login under its account and a third account selected: incomplete, never removed (one removed position proves nothing about the rest of the lineage); controls: that copy with the account still selected removes both (exit 0), a file-only login that is the active one is removed (exit 0), and a login that moved to its account with no third account is found there and removed (exit 0, no false incomplete) (CDX-B20 and N1 of 47166b3); a login of another account that takes the selection while the legacy login is active in both stores leaves the legacy login saved in both and the other account selected, with nothing sent to the Console, while the same login renewed with its `loginId` that learned the account removes both copies, and an untied rotation keeps them (N1 of the security lens of 281ac1c); a lock file this user cannot open stops the logout as not retryable and one that fails for a reason that passes is the retryable local error (N3); the next step of an unreadable selection says to run `ravi whoami` and `ravi logout` again (N2); the logout that begins while another process holds the store lock between saving a renewal slot and moving the selection is never reported as nothing left, with the renewal and a neighbouring account kept and no session revoked (SEG-N1); nothing else saved is `removed` (CDX-B20, N30); the file that names the active login unreadable while the slot lookup is refused keeps B whole in the secret store (CDX-B19, selection unreadable); the early returns say `localRemoval` (CDX-N9); another login that arrives WHILE the renewal for the logout is in flight (with or without an id, the renewal with or without one) is never overwritten, never deleted as a promoted legacy login and never loses the active pointer (CDX-B18); the lookup of the active login refused while the renewal is written keeps the pointer on it, the revocation succeeding or failing, in a secret store (CDX-B17 residual); a command that ends before the renewal it could not save is held on the next run and the owner is told (COR-N3 of 9d10010); two busy stores in a row, the second while the kept renewal is applied again, spend no attempt of the last-attempt batch and recover when the store writes again (COR-N2, `console-bridge-timeout.test.ts`, sync and traces, three failures at attempt 7); a lock file that cannot be opened AFTER the Console accepted the renewal does the same in both consumers, with the mark of the consumed token on disk, one renewal at the Console and the tail of a trace batch given back (CDX-B13); the logout command with the pointer moved to another account during the request removes the logged-out account's secret-store item, with the revocation succeeding or failing, and leaves the other account saved and active (SEG-B1, `refresh-race.test.ts`); accepting an outbox row is one write of the row (`db.test.ts`, a trigger counts the writes); a loss record that names nobody gives way to a loss that names an account, two that name nobody keep the first (COR-N5); a logout of an account that stopped being the active one while the request was out removes that account's secret-store login and not the other's (SEG-N25); a lock file that cannot be opened after the Console rotated the token keeps the renewal in the process, writes the mark of the consumed token to disk additively and fails retryably (SEG-N26, COR-N1); a read with a legacy login file and an unopenable lock file does not throw and reads no login until the migration runs (COR-N1 c, COR-N4); a lock file that cannot be opened BEFORE the renewal means nothing is sent, nothing is marked or reported as lost and the queued attempt (7) is kept, then one renewal delivers once it opens (COR-N5, sync and the unit); an exclusion that throws never takes the rotated renewal with it (COR-N1 of 3c49255, the order and the try/catch of `keepUnstoredRenewal`); a kept renewal whose writer chooses not to store it again stays kept and marked (COR-N3); a logout with the store busy for the whole wait is a retryable error with both accounts saved and nothing printed as removed (SEG-B1); a renewal of the same account stored while the logout ran is removed too, another account made active stays; a removal that fails is an error with the login saved; the conditional removal of an inactive slot lets a failed removal reach the caller instead of answering "replaced" (5012292977); a lock file that cannot be opened is a retryable error for writes and a busy answer for the conditional removal (N23, 5012292971); a renewal the authority reader did not write is kept and the consumed token held back (N24, 5012292930); a kept renewal whose storing fails again for a busy store keeps the queued attempt (5012292959); the predecessor of an approved renewal is looked for in the slot the preceding write used (5012292940) and a failed look at the saved login is a failed outcome (5012292950); a row the Console accepted goes from leased to acked in one write (5012292984). Correction lens of 281ac1c (COR-N5, N1, N6, N7, N8, N9): the two stores holding different versions of the legacy login (the secret store older or newer than the file) are both removed by a promotion proven by `loginId` and another login in the legacy slot of one store stays (`COR-N5 promotion (diverging versions…)`, 3 tests); an older version's leftover copy removed alone while a third account is selected is `incomplete`, never `removed`, with the login under its account and the third account kept (`COR-N5 (diverging versions an older version left…)`); a login that learned its account and rotated its token, found and removed under the account by this very removal, is `removed` (`N1 with rotation`); the legacy position removed alone with the selection elsewhere is `incomplete` in a secret store (`N6 (the outcome is fixed)`) and `removed` in the file store, which lists every login (`N6 control`); a legacy login that cannot be read when the account takes the selection keeps every copy (`N8`); the strict-selection fallback of the first read is not induced by a test (the lenient read fails once and the strict one answers: a declared limit). Codex lens of 281ac1c (CDX-B20/N30 persistent, CDX-B21): a promotion whose removal of the legacy copy had no effect, then a third account selected, then the logout removes the legacy position: `incomplete`, never `removed`, with and without rotation (`CDX-B20 (promotion whose removal had no effect…)`, 2 tests); the account's logout finds and removes the legacy copy that carries the same `loginId` after the account's token rotated, and leaves a copy that cannot be told when no `loginId` exists anywhere (`CDX-B20 (the other direction…)`, 2 tests); a late `whoami` of A does not take the selection from a new login B, and B stays saved, selected and readable (`CDX-B21 (the late whoami of A)`) while the `whoami` of the login still active takes it (control); the logout judges each store by its own copy: A in one store and B in the other leaves B (`CDX-B21 (the logout of A with B…)`), a removal the store does not do is a retryable error, divergent versions of the same login are both removed.
- `src/cloud-auth/chat-relogin.test.ts` (B12): a renewal written after the restored login left (logout) or was replaced (a newer login of the same account) is refused and written over nothing.
- `src/library/client-interruptions.test.ts`: the theme-pointer plan (`dryRun`) says nothing ran and the real change stays uncertain.


- `src/cloud-auth/refresh-race.test.ts`, `chat-relogin.test.ts` (the correction re-read of c6774e7): a loss that names nothing never replaces the notice of a named account when recorded, and a login with no account clears only a nameless notice (N20, two distinct cases); with the store lock held by another process past the wait, a removal of a mark or a notice does nothing, and a new mark is still written, additively, without pruning the others (N19); clearing a mark with no file does not ask for the lock (N19); a login first stored without a user id whose renewal carries one is matched by its token through the active login, stored, and not stored after a logout (N21). Declared (SPEC): the wait length is read from the environment in production; a file copy dated more than 10 minutes ahead is ignored and a clock set back after a fallback write can hide a living fallback (N23).
