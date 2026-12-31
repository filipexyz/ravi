# First hop from a legacy global install: the ONLY spec of the first hop

This document is the single spec of the first hop (legacy global install A → managed release B).
The earlier model documents (`first-migration*.md`, P0, residuals, fencing) and their code were
removed on 22/12. Every guarantee below names the test that proves it (file › describe ›
test). What this version does NOT guarantee is listed at the end.

The operator runs ONE command from a release: `bun --no-install --no-env-file --config=/dev/null ravi-bootstrap.js --next
--execute` (written `bun ravi-bootstrap.js …` below, for short). Recovery, when needed:
`bun --no-install --no-env-file --config=/dev/null ravi-bootstrap.js --recover --execute`. R is that bootstrap.
This spec is the MIGRATION of a machine that already runs a legacy Ravi (no `--fresh`). A machine without Ravi
is a new installation instead: `--fresh`, by the release runbook (`design/release-ci-operator.md` §10).
R does NOT authenticate itself. R, the importer (`ravi-stage-from-dir.js`) and
the anchor are downloaded from the same release. Before running them the operator checks the attestation of
both files (`gh attestation verify`, the exact command in the release runbook, `design/release-ci-operator.md`
§10) and the anchor's fingerprint against the one noted at key generation; both run with
`bun --no-install --no-env-file --config=/dev/null`, so a `.env` or `bunfig.toml` of the current directory never applies.
PREPARE the migration: run steps 1 to 6 of the release runbook §10 in the SAME account, as the Ravi user, with the
chosen `next` release (R refuses without the anchor installed in the home, step 4, and reads the catalog that step 6
imports); confirm that the `next` head is the wanted version; WITHOUT step 7, and NEVER `--fresh` over an install A;
then run `bun --no-install --no-env-file --config=/dev/null ravi-bootstrap.js --next --execute`.

RETURN from an interrupted hop (a separate procedure): use the authenticated bootstrap already retained (the same
`ravi-bootstrap.js` checked when the migration started): the preview `--recover`, then `--recover --execute`; if the preview
requires a discard approval, run the full line R prints, with the transaction's token. No new import, new anchor or
catalog update is required: the decision of the return depends on neither the anchor nor the catalog (R reads the
anchor only for the initial notice; the recovery policy is empty). R prints its commands in the short form (`bun ravi-bootstrap.js
--recover …`): run them with the full prefix `bun --no-install --no-env-file --config=/dev/null`, keeping the rest of
the line (the transaction token included).

## 1. Eligibility (narrow, decided 22/12): refused before ANY effect
Only the form the lab rehearses migrates: Linux x64, a regular user or root (accepted 30/12) whose `HOME` is the
account's own home in the password database (the same account lookup by UID as the anchor's, done once; not Bun's
`userInfo()`, which can inherit HOME), so a `sudo` that keeps another user's HOME is refused before PM2 is read, the Bun global package
`~/.bun/install/global/node_modules/ravi.bot`, PM2 with one `ravi` (≤1 `ravi-channels`, ≤1
`ravi-nats`) run by that package, the default state `~/.ravi` as a real directory without a
diverging RAVI_STATE_DIR in which every entry belongs to this account (lstat of the whole tree, links not followed:
no mixed owners), the running daemon's `IS_SANDBOX` equal to the one the new daemon will get (it is what lets
Claude Code run as root; the new daemon gets it from `~/.ravi/.env` when the file sets it, else from the shell that
runs the hop, so the hop compares that shell with `/proc/<pid>/environ` of the running `ravi`; the value is recorded in
`distribution/legacy-sandbox.json`, bound to the hop's target, and `--recover` compares its own shell with it before any
read of PM2, lock or write, because a return starts A again from that shell: `legacy-sandbox.test.ts`), as root no entry
of the state and not the folder of the `ravi` link writable by the group or others, and a legacy version whose cleanup rules were read: the range 3.261116.4 to 3.261213.13, as listed by the generated inventory
(`src/distribution/legacy-cleanup-inventory.json`, `scripts/legacy-cleanup-inventory.ts`). Older than 3.261116.4 is refused and pointed to
3.261116.4, the first release whose source has the thread schema fence (`thread_schema_fence`). 3.261113.3 (the
fence-adoption waypoint, `state_schema_versions`) and the five releases after it predate the thread fence and were
never rehearsed; no known client runs them (30/12), so they are refused rather than proven.
Anything else is refused in Portuguese, saying what to do, before the catalog is read and before any
download, staging, stop or write. The only processes R starts before such a refusal are READ probes,
listed here: the account lookup by UID that finds the trust anchor's home (`getent passwd <uid>` on Linux,
`dscacheutil -q user -a uid <uid>` on macOS; read only, always run first); one `pm2 jlist`, and only when this user's
PM2 daemon is alive (its pid file, `kill -0`, and that pid's command line is PM2's "God Daemon" of this
`PM2_HOME`, so a stale pid file with a reused pid is not a PM2: `first-hop-eligibility.test.ts` › "N13"); without a
live daemon there are ZERO calls to PM2 and nothing else is started besides the account lookup; and, once
eligible, the references scan's `crontab -l` and `pm2 jlist`. The `ravi` entry must be online with a pid (a stopped registration is refused),
and the user's `ravi` must be a symlink into this package in a writable directory (a regular wrapper or
no link is refused, never moved silently).
- `src/distribution/first-hop-eligibility.test.ts` › first-hop eligibility › "every other form is refused in Portuguese, with what to do", "macOS is refused before PM2 is even read"; › root (30/12) (accepted in /root; another HOME, a file of another owner and a different `IS_SANDBOX`, each with its exact text); › host probes for root.
- `scripts/bootstrap-env.test.ts` › first hop refused before any effect (N16) › "an ineligible installation is refused with no fetch, connection or write, and no process but the account lookup" (the lookup is counted apart), and › "B15" (PM2 executions counted by a stand-in `pm2`: zero without a live daemon).
- The supervisor refuses an ineligible legacy version and a version also pinned in the catalog
  (decided by the installation, never by the catalog): `github-distribution.test.ts` › "a global
  install of an eligible legacy version is the local record, and the same version pinned in the
  catalog is refused (B13)".

## 2. What the hop proves before stopping anything
- The live legacy daemon holds THIS state's stores, proven outside its code
  (`src/distribution/legacy-proof.ts`): every regular file it holds open is classified by content
  (SQLite header), any SQLite outside the stores refuses, every descriptor named as a store must be
  that very inode (any suffix, with or without extension), an unreadable descriptor refuses, and the
  environment (`/proc/<pid>/environ` + the `.env` unchanged since boot) agrees; both samples come
  from one life of the PID. Tests: `legacy-proof.test.ts` › legacyStoreBinding … (12 tests) and
  › B7: databases by content, stores by identity, one process life (4 tests).
- The PATH link R recorded resolves into THIS A's package and its directory is writable
  (`legacy-path.test.ts` › "B5: a link into another installation … is refused before A stops",
  "B5: a directory the user cannot write is refused before A stops (EACCES)", "B5: a link changed
  concurrently (after the record) is never overwritten").
- The shell's NATS_URL agrees with the installation's `.env`, at both R entries and in the
  supervisor (`bootstrap-env.test.ts` › broker preflight at both entries (B9, N17)).

## 3. A is a local record; what the hop keeps is out of the legacy updater's reach
- `legacy-record.test.ts` › legacy predecessor record (4 tests); › first-hop snapshot id, out of the
  legacy updater's pruning (2 tests). The table of what each legacy version deletes is in the section
  "Where the first hop keeps what it still needs" below.

## 4. PATH
R records the link before the hop; the supervisor moves it once B is active and BEFORE the journal
closes; a return moves it back; a link the user changed is never overwritten in either direction;
temporary names are random and exclusive. A move that fails (no inode, no permission) does NOT commit the
hop: the journal stays `promoting` with `pathPending`, R says what to fix and that
`bun ravi-bootstrap.js --recover --execute` finishes it, and that recovery finishes the move (or accepts a
link the operator changed) and only then closes the hop. The recovery finishes B ONLY with B confirmed (and
confirmed again right before the close); without B it tries the ordinary return to A (which may ask for the
approval); with PM2 unreadable or not running it decides nothing. The preview (`bun ravi-bootstrap.js --recover`)
says which of the three it will TRY, and never reads PM2 when its daemon is not running. R says "managed" only after reading where the link
resolves. Tests: `legacy-path.test.ts` (settleFirstHopPath), `github-distribution.test.ts` › B5. Tests: `legacy-path.test.ts` (8 tests, including "B5:
the link is recorded before the hop and moved by the supervisor; the return compensates" and "the
link swap never removes or reuses a temporary name someone else created").

## 5. The return to A
- Automatic when B never wrote: `github-distribution.test.ts` › return to a legacy global
  predecessor › "returns to A by itself, closes the transaction and saves A with its broker".
- A write B made after the first comparison is never handed to A without approval: › "B2: a write B
  makes after the first comparison is never handed to A without approval" (B stopped, A not
  started, approval token, B's write kept in `distribution/discarded/<id>`).
- A return without a copy is always finishable by the recovery: › "B1: a return without a copy, cut
  at settle|empty-save|daemon-start, is finished by the recovery (no restore journal needed)".
- Once A was being started, a resumed return removes and restores nothing again: › "B1/B3: once A
  was being started, a resumed return removes and restores nothing again".
- The recovery never reads the catalog: › "B6: the recovery of a first hop never reads the catalog". The
  compensation of a partial stop uses the local recovery store (› "B6: a partial stop…", through the store
  factory, not through a real partial stop of the supervisor: limit 13b).
- A B registration with no PID and no receipt (died before its entry guard) is accepted on PM2's
  evidence and removed by pm_id with the guarded delete: › "B10: …". Guarded delete:
  `legacy-record.test.ts` › guarded pm2 delete <id> (3 tests).
- Only B's release or A's global package is ever removed by a return.
- The returned A's new PID must hold this state's stores (its receipt's storeHash, or the open-files
  proof when it has none), and the window has a floor that is REALLY waited (a monotonic clock, at
  least two samples, slow PM2 reads never shorten it), with health samples through all of it: › "B12: the returned A must hold this state's stores…", "B12: a
  first-hop return is never confirmed on a window below the floor…".
- PM2's saved list is read back after every save and must hold A (or B) with its launch command and
  restart setting, AND the roles recorded in the journal when the hop began (the channel runner if it
  existed, a local broker running and saved; an omission from both PM2's live list and the dump is caught); a failed save after A is up marks a repair pending and is
  never reported as success: `legacy-record.test.ts` › "B8: the broker and A's launch command are
  part of what must be saved"; `github-distribution.test.ts` › "keeps A in PM2's saved list when a check
  after A started fails", "B8: when the rescue save fails too, the repair is marked pending…", "B8: every save
  is checked against the roles the hop began with…", "B8: B's saved registration must restart by itself", and at
  the return's own empty save › "B8 at the return's own empty save". The supervisor's two saves on the way to B
  call the same check, proven there only by the VM rehearsal (limit 13a).
- Room for the copy-back is checked per DEVICE before anything is removed: every staged copy counts,
  the snapshot's own disk included (a distribution restore never renames the snapshot into place), files on
  one device add up, valid staged copies of a resumed restore are not counted twice, and on a legacy hop the
  room is reserved even when no copy is planned (a late write by B turns it into one after B is gone).
  Insufficient room refuses with ZERO deletes: `legacy-record.test.ts` › B11 (3 tests), `github-distribution.test.ts`
  › "B11: without room … ZERO deletes" (2 tests).
- An approval names the transaction it was shown for: `legacy-record.test.ts` › N15 (1 test).
- A return closes only from its proven end, and a repeated recovery confirms: › "N14: a legacy
  return closes only from its proven end (restored), never from saved"; the success test checks
  the `legacy-returned.json` outcome.

Com primeiro salto pendente e daemon PM2 ausente, R pode ler a âncora, os registros locais e a prova de vida. Recusa antes de chamar `pm2 jlist`, adquirir o lock, decidir a direção ou alterar o estado (exit 1). restabeleça o PM2, confira que não restam processos do Ravi órfãos e repita a prévia.

## Interrupted updates in this version (decided 22/12)
An interrupted update is resolved by the operator: on the next `ravi update` (which refuses, in Portuguese, and
names the next step) or with `ravi update --rollback` (preview) and `ravi update --rollback --execute`. An
interrupted FIRST hop is resolved only by R: `bun ravi-bootstrap.js --recover` (preview) and
`bun ravi-bootstrap.js --recover --execute`. There is no autonomous recovery in this version (no worker started
by the daemon, no automatic finishing of an update). PM2's saved list holds no Ravi while the stores are copied
and while a return restores them (the two windows below), for every update. Autonomous recovery and a saved list that is never
emptied are later work.

## Known limitation: the forward window (decided 22/12, kept open)
What happens: on the way to B, the supervisor removes A from PM2 and saves the list without
`ravi`/`ravi-channels` before it copies the databases (the snapshot needs every writer stopped),
then starts B and saves the list with B.
Duration: window ≈ size of the databases ÷ copy throughput of the customer's disk, plus B's start
and the `pm2 save`. Measured on the lab host UNDER the user's IO cap (25 MB/s write, 100 MB/s
read): 53.2 s for a 1028 MB `ravi.db` (the cap alone accounts for ~41 s of writing). The real time
depends on the customer's disk; no uncapped measurement was taken.
Consequence (the states are distinct, and "only NATS in the dump" proves nothing about the files):
- during the COPY (A stopped, before B starts): a restart brings back only NATS and the databases are A's
  (the copy only reads them);
- from B's FIRST OPEN until B's daemon start saves the list (`daemon-restart-supervision.ts`): a restart
  brings back only NATS, but B may already have written the databases;
- after that PARTIAL save (B's daemon saved, before the runner and the hop's own checked save): a restart
  brings back the broker and B's daemon without the runner;
- after the FINAL save: B with its runner.
In all of them `distribution/pending.json` stays open, and the customer has no complete Ravi until the
recovery runs. R prints, before the hop, in Portuguese: "Se o computador reiniciar durante esta
etapa, rode: bun ravi-bootstrap.js --recover --execute". Saving A back into the list during the
copy is not done: a resurrected A during a partial snapshot with an open journal is a new class
of failure. Boot-time recovery is product backlog (a new piece, not in the first release).

## Known limitation: the return window (decided 21/12, kept open on purpose)
What happens: during a return to the legacy A, the rollback removes B from PM2 and saves the
list WITHOUT `ravi`/`ravi-channels` (only `ravi-nats` stays) before it restores the stores and
starts A. Nothing in the saved list may open the state in that window: the legacy A knows
neither the journal nor the fence and must not boot on a state under restore, and neither may B.
Consequence: a host restart inside that window brings back only NATS. The databases are intact
(the snapshot and the moved-aside files are both on disk), `distribution/pending.json` stays
open, and the customer has no Ravi until the recovery runs. Closing the window would need a
recovery process at boot, a new piece at the riskiest point; it is not part of the first release.
Recovery: `bun ravi-bootstrap.js --recover --execute`. When B had already written the stores the recovery
refuses, in Portuguese, changes nothing, and prints the full approval command
`bun ravi-bootstrap.js --recover --execute --accept-discard=<token>` with this transaction's token: copy that
line as printed (a bare `--accept-discard`, or a token of another transaction, is refused). It is
idempotent: rerun after a crash at any step. A new `--next`/`--stable` refuses while the hop is
interrupted and names that command. Do NOT run the legacy `ravi daemon start` first: A would
start on a state the recovery has not finished. Failures after A is up keep A in the saved list.
Lab proof: recovery killed while stopping B and rerun; a simulated
restart (`pm2 kill` + the user's PM2 service restart) inside the window, then the command above.

## Recovery broker (incident on the lab host, 21/12)
What happened: the bootstrap's in-process `--recover` for the first hop did not read the state's
`.env`, and its legacy runner probe used the shared NATS client. Run from a source tree (the lab)
that client refuses every broker before connecting (`NATS_ISOLATION_REQUIRED`), so the probe
always failed ("legacy runner health not proven"). A distributed R would have fallen back to the
default broker `127.0.0.1:4222`; on the lab host that port belongs to another account's broker.
What did NOT happen: no connection was opened to that port (or to any broker) by the recovery,
no credential was sent, and nothing of that account was read, written or restarted. (First
reported as a connection attempt; corrected after reading the isolation check.)
Fix: `scripts/bootstrap-env.ts` is imported first and applies `<state>/.env`; `--recover`
refuses, before any connection, a non-default state with no `NATS_URL` ("não achei o NATS desta
instalação; recusei usar o padrão para não falar com outro Ravi na mesma máquina"); and the
probe gets its own connection to that explicit broker (`recoveryBroker`), never a library
default. Test: `scripts/bootstrap-env.test.ts` (connection spy; no attempt; mutant checked).

## Where the first hop keeps what it still needs (out of the legacy updater's reach)
What each legacy updater deletes (read from the tags of filipexyz/ravi.bot and, for 3.261213.13,
also from the installed bundle's source map):

| Legacy version | Deletes |
|---|---|
| 3.261116.4 to 3.261119.17 (class `bun-lock-only`, 52 tags) | no snapshot mechanism (`src/update-snapshot.ts` absent); only `~/.bun/install/global/bun.lock` |
| 3.261119.18 to 3.261213.13 (class `snapshot-prune`, 451 tags, 3.261213.12 included) | on each snapshot: `updates/snapshots/<id>` matching `^\d{8}T\d{6}Z-[0-9a-f]{6}$` (except the kept one), and `.ravi-update-candidate-*` / `.ravi-update-restore-*` next to the stores; its own `runtime-processes/<name>.json` |

The classes are not assumed: `scripts/legacy-cleanup-inventory.ts` reads every tag in the range and writes
`src/distribution/legacy-cleanup-inventory.json`. For a tag without `src/update-snapshot.ts`, every deletion call in the
updater files (`src/update*.ts`, `src/cli/commands/update.ts`, tests excluded) must name `bun.lock`. For a tag with it,
the three pruning literals (`SNAPSHOT_ID_PATTERN`, `CANDIDATE_PREFIX`, `STAGED_PREFIX`) must be exactly the ones above.
No updater file in any of them names `distribution`. A tag that fits neither class fails the script, and the first hop
accepts only the versions the file lists (`--check` rereads the tags and fails on any difference; CI runs it in the
"Ratchet, build, runtime checks" job, with full history and the v3 tags fetched). The script reads
code; it does not run any legacy release. 3.261213.12 has a tag but no npm package (it was unpublished). Between the v3.261213.12 and v3.261213.13 tags `src/update-snapshot.ts` is
identical and no table or index changes (read for PR #1606).

The pattern is anchored and never changed since it appeared (commit dada9711c8). None of them
touches `distribution/`. So:
- the snapshot of A taken by the first hop has the id suffix `-legacy`, outside that pattern;
- on a return, what B wrote goes to `<state>/distribution/discarded/<id>/` (0700), or to
  `.ravi-discarded-<id>` next to a store on another disk, never under `updates/`;
- the journal, evidence and legacy record live in `distribution/`.

## Lab-only fault injection
`<state>/updates/test-cut.json` (`before-stop-a`, `after-stop-a`, `after-snapshot`,
`after-start-b` in fail or kill mode, and `b-boot`, a candidate that never boots) is honored ONLY
by a lab build: the bundle must carry `dist/bundle/lab-cuts`, which the lab build writes and only
`pack-github-release.ts candidate-lab` accepts; the production pack refuses a tree that has it. A
production artifact ignores a valid file; an unreadable file is no cut, with one log line.
This hook stays in the production code: `src/update-test-cut.ts` (the points the
supervisor calls in `managed-runtime-rebind.ts`, and `bootTestCut` at the daemon's entry, `src/cli/env.ts`). Its
lock is the marker file `dist/bundle/lab-cuts` next to the bundle. The production pack (`pack-github-release.ts
candidate`) refuses a tree that carries it, and `verifyTree` refuses any file a signed manifest does not list
("unexpected package entry"), so the marker cannot be added to an installed release. A SOURCE checkout has no
manifest: a build there with that file honors the cuts, `kill` included; only that checkout's own user can create
it.

## What this version does NOT guarantee (hardening backlog)
Each item is a known limit of the first release and a line in the hardening backlog:
1. Authority/fencing by generation with an external compare-and-swap (the removed P0 model). The
   journal is local, schema 1, with a nonce; there is no epoch or external witness.
2. Exclusion against a concurrent actor with the same user, or one that controls PM2, during the
   windows: R and the supervisor hold `update.lock`, but a same-user process can still start a `ravi`.
   In particular (proven on a test host): the legacy CLI called by its
   ABSOLUTE path (`.../node_modules/ravi.bot/bin/ravi daemon start`) starts A on B's state, and A
   opens AND WRITES every store (it consumed a queued message). The PATH link is moved; the absolute
   path cannot be, because the global package is never modified. The only mark A 3.261213.13 already
   honors is the thread schema fence (`min_protocol` above 1, or a phase other than `legacy_ready`),
   and B cannot set it without a new class of change: the control trigger A installed only allows
   `legacy_ready → frozen` (which stops B too), and raising `min_protocol` would need B to replace
   that trigger and speak writer protocol 2 on every thread write. Instead, before the hop R looks for
   callers of the deep legacy path everywhere readable without root (the user's crontab,
   `/etc/crontab`, `/etc/cron.d/*`, systemd units and their drop-ins in `/etc/systemd/system`,
   `/run/systemd/system`, `/usr/local/lib/systemd/system`, `/usr/lib/systemd/system`,
   `/lib/systemd/system` and the user's own, PM2 ecosystem files, PM2 apps other than Ravi's own,
   and the user's shell startup files) and refuses until they
   call `ravi` instead: `legacy-references.test.ts` › V2/N10 (one test per place). The refusal shows
   only `file:line` and the masked deep path, never the line (› "synthetic secrets … appear in no
   output channel"). A LINK is followed (dotfiles managers,
   `systemctl --user link`): › "a linked ~/.bashrc … refuses"; a dangling link, a unit masked by a link
   to /dev/null or a directory runs nothing. A source of the user's own that cannot be read whole
   (including a link to a target the user cannot read) refuses; a SYSTEM file (/etc, /run, /usr,
   /lib) this user cannot read is listed to the operator as "check it yourself", like what needs root.
   NOT covered, and the operator is told to check it: what needs root to read (root's and other users'
   crontabs and units, unreadable system units), and scripts started by hand.
3. A first-open boundary against external tampering of the state between the restore and A's
   first open (the return checks the files it moves, not an adversary editing them meanwhile).
4. Boot-time recovery: a host restart inside the forward or the return window leaves only NATS
   until the operator runs the recovery (both windows are documented above).
5. R's own position and timing: R runs in the caller's process, without a bound on every
   PM2 call; a parent killed after the supervisor committed is covered only by the supervisor's
   relink before the journal closes.
6. The operational counterpart of every model test of the removed P0: nonce swap, lost
   projection, inode swap, reopening a B-only store, lost confirmation and effect reordering are
   not each exercised through R and the supervisor with real resources.
7. The legacy package's dependency tree: only its bundle is hashed; a changed dependency with
   an identical bundle is not detected before A stops.
8. macOS, npm global installs, root with another user's HOME, a state with mixed owners, systemd/manual daemons, other PM2 layouts, a non-default
   state and every legacy version outside the inventory (section 1): refused, not migrated.
9. The save PM2 makes INSIDE B's daemon start (`daemon-restart-supervision.ts`, before the runner and
   before the hop's own checked save): a death there leaves the broker and B's daemon without the runner.
   `bun ravi-bootstrap.js --recover` does NOT show which services are up (its preview reads the
   transaction, the snapshot and the files, not PM2). The operator reads the services with `pm2 jlist` (or
   `pm2 ls`) and `pm2 show ravi-channels`; the recovery then returns to A. Not patched in this version.
10. Hardening backlog, not in this version: collisions of store names with another store's sidecars, and
   absolute credential paths; the removal list of two bundles, proven only by rehearsal; the /proc proof on a
   real new PID without storeHash; the dump before every copy; a PID reused after a restart outside PM2's list;
   a WAL opened read-only; a restart in the forward window (proven by rehearsal, not by an automated test). Also
   proven only by rehearsal, with no named automated test of the whole path: R's message sequence as
   distributed, a discarded copy on another device, the resumed global copy, the approved broker connection,
   the PM2 lists after a reboot, and an independent audit of every write a test makes.
11. R and the trust anchor: o R e a âncora são ativos do release no repositório; a confiança
   inicial é a do repositório (o R não se autentica; a conferência do primeiro contato é a atestação do R e do
   importador, mais a impressão digital da âncora contra a anotação; ver o início deste documento); o R imprime
   a impressão digital da âncora e o operador a confere com a que
   anotou na geração da chave (decisão do operador em 22/12: assinatura no CI com aprovação do Luís; o canal
   autenticado público fica no backlog). Implemented in `src/distribution/anchor-fingerprint.ts` (the
   fingerprint, shared with the signer and the key generator) and `src/distribution/anchor-notice.ts` (R's
   notice and gate): at the start of `--next`, `--stable` and `--recover` that pass the environment's local check
   (`scripts/bootstrap-env.ts` may stop before, on a broker mismatch, with nothing done and nothing
   authorized), before any effect, R prints "Âncora de confiança: impressão
   digital <hex>; confira com a que você anotou ao gerar a chave", with the 8 groups and the epoch. An
   anchor that cannot be read, is unsafe or holds no valid key refuses `--next` and `--stable` there;
   `--recover` only warns ("a recuperação segue: a volta à instalação global não usa a âncora") and goes on: the
   return to A never depends on the anchor or the catalog, so the customer's way out works with a
   lost or corrupted anchor (› "--recover: a missing, unreadable or loosely-moded anchor only warns"). Format: SHA-256 of the 32 raw bytes of
   the Ed25519 public key, lowercase hex (64), also in 8 groups of 8. Tests: `anchor-fingerprint.test.ts`,
   `bootstrap-env.test.ts` › "B2 (3rd security re-read)", and R's own preview and execution on a fixture
   state (`github-distribution.test.ts` › "B25/B26/B19"). WHEN the operator compares: before confirming any
   `--next`/`--stable`/`--recover` they read the fingerprint R printed and compare it with the one NOTED when
   the key was generated (kept apart from this host), never with a value printed by this same tool or file.
   What it does NOT give: the comparison is the operator's; R cannot know the noted value.
12. The second comparison of the stores (under the store locks, before the previous release gets them) is written
   for any pair, but today only the first hop decides "nothing to restore": for a managed pair the guard is
   unreachable (`manifest` is the binding). Its test is the first hop's (› "B2: a write B makes after the
   first comparison").
13. Proof limits (decided 22/12), each with what the operator does:
   a. The supervisor's own saved-list checks at its two saves on the way to B (after A stops, and after B
   starts) have no named test of the first hop (no test runs the supervisor for it); the check itself and
   the return's save are tested, the two supervisor calls only by the VM rehearsal. If one of them failed to
   catch a save that lost the broker or the daemon, the hop would go on and a later restart could bring back
   an incomplete Ravi: the operator reads `pm2 jlist`, and with an interrupted hop runs
   `bun ravi-bootstrap.js --recover` (preview) and `--recover --execute`.
   b. The catalog guard while the supervisor compensates a REAL partial stop of A is tested through the
   store factory, not through a real partial stop. If that compensation failed, the hop stays interrupted:
   `bun ravi-bootstrap.js --recover --execute` returns to A and never reads the catalog (› "B6/B17").
   c. In the unit test of the PATH repair, B's identity uses a stand-in (the fixture's PIDs are not real
   processes); the real check (the supervisor's own) ran on the VM. If it refused a healthy B, the repair
   would not finish B and the recovery would return to A with nothing lost; the operator runs the update again.
   the named PATH-repair tests prove the internal chain (the supervisor's close step, R's repair function, the
   return from the receipt); which of R's two paths runs (finish B, or return to A) and the preview's wording
   are proven by the rehearsal of a failed PATH move, not by a named test of R's dispatch.
14. Further limits of this version (decided 22/12):
   a. R's PATH repair confirms B by its identity, receipts, dump and topology, but NOT by the daemon's
   `ready` phase as the supervisor does: right after a restart, B could be confirmed while it is still booting.
   If B then fails to start, the receipt stays, and `bun ravi-bootstrap.js --recover` (preview, then
   `--execute`) returns to A from it.
   b. Narrow edits the tests would not catch: one of the two dump checks of the
   repair, a looser B identity, the nonce re-read, R's dispatch to the repair, the `crontab -l` timeout alone,
   and the three supervisor points of item 13. Hardening backlog.
