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
- `ravi logout` deletes only the active user's credentials.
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
- `src/cloud-auth/refresh-race.test.ts` (B10, B5, B14, N8): a refusal of the login that was active when the renewal began removes it only if it still holds the refused token inside the store lock (a login of another account saved meanwhile stays, nothing is recorded); a full uncertain-renewal file (4096) with no list of saved logins keeps every entry and takes no new one (held in the process, reported); a 401 whose body does not come stays an interruption (not `AUTH_REQUIRED`), a 503 keeps its status; the renewal of one account leaves another account's loss notice.
- `src/cloud-auth/refresh-race.test.ts` (B11, N7, real processes in an isolated state directory): a lock holder that is stopped (SIGSTOP) for good, with an owner file a day old, is not replaced, a writer waits its deadline and stores nothing, a logout and a removal by identity are refused with the logins untouched, and its death frees the lock at once; a writer paused between its last check and its commit (a barrier) keeps the lock to the end and its late release removes nothing of anybody else; six processes recovering the same dead holder and then taking the lock back to back 40 times each never share it (a marker per critical section, no violation) and exactly one broke it; a pid that now belongs to another process (its start an hour away) is not a holder and the same process is; two breakers of one dead holder: the second cannot move the successor's lock; the fences before the credential write and before the pointer move stop a holder that lost its lock; the lock is made with its owner and leaves nothing behind. Mutants killed: age-based break, release in place, each fence, removals without the lock, pid reuse, non-exclusive break.
- `src/cloud-auth/refresh-race.test.ts` (secret store under the lock, with stand-ins for `security` and `secret-tool` found first on PATH, never the real ones): a write the store refuses is stored in the file store and read back as the saved login, a logout clears both; after a cancelled write the next try stores in the secret store again and the newest copy wins; a holder killed while its helper waits on a prompt: the next writers wait for it (nobody is signalled) and nothing newer is written for its late answer to land on; a prompt that stays open keeps the lock and a competitor waits its limit and fails without writing. Nobody is signalled to settle a dead holder's helper: with the helper still waiting on its prompt the next writers wait, fail retryable, store nothing newer, and after the late answer (the dead holder's login) the next login goes through; a foreign process that opened the registration as its descriptor 3 is waited for and never touched; a registration that is not a pipe is no proof and nothing is handed on; a helper is not started under a lock that is not its holder's, nor when the lock changes hands after the registration is open (a barrier right before the start); a holder paused at that barrier and killed leaves nothing started and the next login goes through at once; the file copy of a cancelled write is gone once the secret store accepts a write; a logout the secret store refuses removes nothing and works on the retry; only the helper itself carries the payload in its command line. Evidence by stand-in vs real binary: the stand-ins prove the protocol; the declared limit (a helper that closes descriptor 3 early) is shown with a stand-in that does; the real macOS `security -i` is observed to keep the inherited descriptor for as long as it runs (no credential, no keychain item), and nothing was observed for `secret-tool`. Mutants killed: handing the lock on without a proof of the end, treating a non-pipe registration as ended, treating "would block" as ended, no settling at all, reading the preferred copy only, not clearing the file store on removal, no last check, no first check, a logout without the verification, keeping the file copy.
- `src/sync/console-bridge-timeout.test.ts` (B14): a 401 whose body does not come keeps the batch `failed` with one attempt (no dead letter, no renewal started), and the same batch is delivered once the answer comes.
- `src/cloud-auth/refresh-race.test.ts`, `chat-relogin.test.ts`, `remote-gateway.test.ts`, `cloud-auth.test.ts`, `console-bridge-timeout.test.ts` (the CodeRabbit review of f1c86bb): a kept renewal whose predecessor was logged out between the look and the write is dropped and nothing is written; a refusal whose removal found the store busy still records the loss; a store holding a live lock makes the record of a loss and of a held renewal wait for it; an unreadable file of held renewals is repaired by saving another account while the first account's renewal stays held; an owner file that cannot be read is waited for and never broken; a login with no user id is matched by its token; a partial import keeps its own guidance across the gateway; a chat approval stored without becoming active does not seed the project default; a 401 whose body does not come renews and delivers in the same attempt, also on the last attempt (no dead letter).
- `src/cloud-auth/refresh-race.test.ts` (the security review of 1fa4802): a `ravi logout` that completes between the look and the write of a kept renewal is not undone, in the file store and with a secret store, the stores read again (N16); a helper whose registration cannot be made (`mkfifo` fails) is not a refusal of the secret store: nothing is written in clear and the error says what to fix (N14); the hourly sweep keeps the registration of a broken lock while a helper still holds it (N15); a file copy of a secret-store login dated in the future never wins (N13). The helper-start barrier of the tests is installed by the test fixture, not read from the environment by production code (N17).
- `src/cloud-auth/chat-relogin.test.ts` (B12): a renewal written after the restored login left (logout) or was replaced (a newer login of the same account) is refused and written over nothing.
- `src/library/client-interruptions.test.ts`: the theme-pointer plan (`dryRun`) says nothing ran and the real change stays uncertain.

