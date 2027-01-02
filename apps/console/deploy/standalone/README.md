# Standalone Console

One command installs a single-tenant Ravi Console on one machine. Nothing leaves the machine and no DNS is
needed: you reach it by IP.

```
sudo ./deploy/standalone/install.sh --image-tar console.tar --address <public-ip>
```

It generalises the pilot (`deploy/selfhost/`) into something a person can repeat. The pilot
stays as it is.

## What you get

| Piece | Where | Notes |
|---|---|---|
| Console | `https://<address>/` | one organization, one owner |
| Identity provider (Keycloak) | `https://<address>:8443/` | realm `ravi`; the owner's password is temporary |
| Postgres | internal | databases `console`, `workflow`, `keycloak` |
| Scheduler | internal | calls the HTTP jobs of the open modules every minute they are due |
| Caddy | ports 443 and 8443 (and 9443 with Pages) | one certificate from a private CA; the address is its only name (with Pages, also `*.<pages-domain>`) |
| Ravi CLI | the invoking user's own, from a signed release | **not installed by this script**: it must already be there, or pass `--skip-ravi`; trusts the private CA |
| Ravi daemon | the invoking user's PM2: `nats` and `ravi` | NATS with JetStream on `127.0.0.1:4222` only; comes back after a reboot |

With `--pages-domain` it also runs **Pages** (see [Pages](#pages)): the Pages runtime, an S3-compatible store and a
small resolver. Pages is the only piece that needs DNS: one name per site, under the domain you give.

With Pages it also offers a text conversation with the Ravi agent of this machine (see [Messages](#messages)). Not here
yet: the Cloudflare Workers, Omni and the channels that need it (WhatsApp), and removal. A
verified backup is below ([Backup](#backup)), and an in-place upgrade of the Console and Pages images
([Upgrade](#upgrade)); going back after an upgrade, or restoring a backup, is not a command yet. See [Limits](#limits).

## Requirements

- Linux amd64 with `systemd` (tested on Ubuntu 24.04), 2 vCPU, 8 GiB of RAM, 20 GiB of disk. Root.
- Outbound internet during the install (Docker, the third-party images, `pm2`, one `nats-server`
  release from GitHub, and Node.js 18 or newer from the distribution when the machine has none).
- Ports 443 and 8443 (and 9443 with Pages) open to whoever administers it, and only to them.
- With Pages, the Docker ranges `172.30.231.0/24` (backend) and `172.30.232.0/24` (capture) free on the host, so the proxy
  and the resolver have fixed addresses. A host already using one makes `compose up` fail on every run; there is no override
  yet. Also `python3` already installed: the installer checks `--pages-domain` with it before it changes the host, and
  stops with that message when it is missing.
- **A working Ravi CLI for the user who runs `sudo`**, installed from a signed GitHub release (see `docs/start/install`: download the
  release files, check the trust anchor, `ravi-stage-from-dir.js`, then `ravi-bootstrap.js --next --fresh --execute`), unless you
  pass `--skip-ravi`. Ravi is not distributed through npm any more, so this script never installs the CLI from there: it
  looks for `ravi` in `~/.ravi/distribution/current/bin` and `~/.bun/bin` of that user, stops before it changes anything
  on the host when there is none or it does not run, and warns when it is not the launcher a signed release leaves. It
  does not verify where that `ravi` came from.
- The Console image, built from this repository by `Dockerfile.selfhost`. It is private, so it travels as an archive.

## Install

1. Build the image archive on a build machine, from `apps/console`:

   ```
   docker build -f Dockerfile.selfhost -t ravi-console:release .
   docker save ravi-console:release | gzip > console.tar.gz
   ```

2. Pack what the installer needs from this repository (from the commit `HEAD`, so commit first; also from `apps/console`;
   the build machine needs `python3`, which keeps only the open modules' manifests) and copy it, with the image archive,
   to the machine:

   ```
   deploy/standalone/bundle.sh                       # writes ravi-standalone-<commit>.tar.gz
   scp ravi-standalone-<commit>.tar.gz console.tar.gz <user>@<public-ip>:
   ```

   On the machine:

   ```
   mkdir ravi-standalone && tar -xzf ravi-standalone-<commit>.tar.gz -C ravi-standalone
   sudo ravi-standalone/deploy/standalone/install.sh --image-tar console.tar.gz --address <public-ip> --owner-email you@example.com
   ```

   The bundle holds the installer, the module manifests the scheduler reads its jobs from, and the commit; no Console
   source and no secret. `installation.json` records that commit.

   `--address` defaults to the EC2 public IPv4, then to the source of the default route.

3. The installer prints the Console URL, the owner and the **temporary password**, once: a run after that one says the password was shown earlier (the owner may have replaced it at the first sign-in) and does not print it again.

Re-running after a failure is safe: the files it generated are kept and the steps that follow are idempotent. The Ravi
CLI is never installed or changed by this script (moving it to another release is the job of `ravi update`, which restarts
the daemon around the change) and a daemon that is up is not restarted. The public workflow does not prove the re-run (see [Checks](#checks)).
Running it over a finished installation is refused (`installed.json` exists), and so is another `--root` on a host that
already has one. It never deletes anything.
`--skip-daemon` uses the Ravi CLI that is already installed but does not start the daemon; `--skip-ravi` uses neither: the Console
is installed alone, without a Ravi on the machine. (`--ravi-channel`, which chose an npm tag, was removed: the installer refuses it.)
If a previous run died while generating files, the half-written directory has to be moved aside by hand.

## First sign-in

1. Open `https://<address>/`. The browser warns about the certificate, because the CA is private. Either accept
   the warning once or trust `/opt/ravi-standalone/secrets/tls/ca.crt` (root-readable; the installer also places a copy at
   `/usr/local/share/ca-certificates/ravi-standalone.crt`).
2. Sign in as the owner with the temporary password. Keycloak makes you choose a new one before anything else.
3. Link the Ravi on the machine, in a new shell of the user who ran `sudo`:

   ```
   ravi login --console https://<address> --no-open
   ```

   Open the printed URL, sign in, and approve the code. `ravi whoami` then names the organization.

## Adding people

Sign-in is OIDC with the local Keycloak, and a person signs in only after the operator of the machine provisions them
by their Keycloak user (issuer and subject). Invite links and "add without invite" are not available on this installation:
the Console says so and points here. Sharing a page or a meeting with an email that has no account is refused too.

1. Create the account in the realm `ravi` of Keycloak, with the email marked as verified and a temporary password. The
   admin console is closed by default; open it as described under "Limits", and close it again afterwards. Copy the
   user's ID: it is the subject the Console signs them in with.
2. Add them to the Console, as root on the machine:

   ```
   sudo docker compose -p ravi-standalone -f /opt/ravi-standalone/compose.json run --rm -T --no-deps \
     -e RAVI_SINGLE_TENANT_BOOTSTRAP=true -v /opt/ravi-standalone/secrets/bootstrap.json:/run/bootstrap.json \
     console bun scripts/add-single-tenant-member.ts /run/bootstrap.json \
     --subject <Keycloak user ID> --email <email> --name "<name>" --role viewer
   ```

   `--role` is one of `owner`, `admin`, `developer`, `viewer` and `billing`, and `viewer` is the default. The command
   records the person in `secrets/bootstrap.json` and provisions only them, as the installer's bootstrap did for the owner.
   Running it again for the same person changes nothing. It refuses, and changes nothing, when the subject is already
   in `secrets/bootstrap.json` with another email, name or role, when the email belongs to another person, and when
   the person was removed in the Console: it never links an account by email and never brings back someone who was
   removed. If it stopped after the database accepted the person but before the file was written, run it again with
   exactly the same values.
3. They sign in at `https://<address>/` and set their own password. Roles are changed and people are removed in the
   Console, under the organization's members.

Run the command for one person at a time: it rewrites the manifest file in place (the file is mounted on its own, so
it cannot be replaced by a rename). After someone is removed or gets another role in the Console, the manifest no
longer matches the database for that person, and running `install.sh` again stops at its `identity` step. To run it
again, take that person out of `secrets/bootstrap.json`, or set their role there to the one they have now.

## The Ravi daemon

After the CLI, the installer starts the daemon the way the Ravi docs describe it for a host that uses neither
WhatsApp nor Omni ("Run without Omni"), and does not run the setup wizard:

1. Node.js 18 or newer (PM2 needs it), from `apt` when the machine has none.
2. `nats-server` **v2.12.5**, the version Ravi runs against today, from the official release. Its SHA-256 is pinned
   in `install.sh`; an asset that does not match is refused. A `nats-server` already on the machine is used as it is.
3. PM2 for the invoking user, with NATS on `127.0.0.1:4222` and its JetStream state in `~/.ravi/jetstream`.
   Nothing in the installer removes that directory.
4. `NODE_EXTRA_CA_CERTS` in `~/.ravi/.env` (mode 600). Bun, which runs the daemon, reads that variable only from the
   environment a process is started with. The `ravi` CLI loads `~/.ravi/.env` into its environment and hands it to PM2
   whenever it starts or restarts the daemon, and `pm2 save` keeps it for a reboot; without this line an agent's call to
   the Console fails the TLS check of the private CA. Restart the daemon with `ravi daemon restart`, which does that;
   `pm2 restart ravi --update-env` from a shell without the variable would lose it. The Standalone E2E reads the variable
   from the daemon process's environment after the install and after PM2 is brought back by its unit (see
   [Checks](#checks)); no workflow reads the saved PM2 dump directly, and none checks that the daemon trusts the CA in a
   TLS call.
5. `ravi daemon start` and a wait for the daemon's own `Daemon ready` line (PM2 saying `online` only says it was
   launched), then `ravi settings set defaultTimezone`. The order matters: the daemon creates the state database as it
   starts, and the CLI refuses to create one (`STATE_SCHEMA_NOT_READY`). The Ravi docs list the settings first, which
   the current `next` release does not accept.
6. `pm2 save` and `pm2 startup systemd`, so `nats` and `ravi` come back after a reboot, and
   `ravi agents sync-instructions --agent main --materialize-missing` for the instructions file of `main`.

No model credential is installed. To let the agent `main` answer a turn, as the same user (Claude shown; `read -rs`
keeps the token out of your shell history):

```
read -rs CLAUDE_TOKEN
printf '%s' "$CLAUDE_TOKEN" | ravi runtime providers claude configure --stdin --set-provider
unset CLAUDE_TOKEN
ravi agents set main provider claude
ravi daemon restart -m "main uses claude"
ravi sessions send main "hi" -a main -w
```

## Pages

Pages is optional. Give the installer a domain and the Pages image:

```
docker build -f workers/pages/Dockerfile -t ravi-pages:release .      # on the build machine, from apps/console
docker save ravi-pages:release | gzip > pages.tar.gz
sudo ravi-standalone/deploy/standalone/install.sh --image-tar console.tar.gz --address <ip> \
  --pages-domain pages.ravi.internal --pages-image-tar pages.tar.gz
```

What it adds:

| Piece | Where | Notes |
|---|---|---|
| Pages runtime | `https://<site>.<pages-domain>/` | `workers/pages/selfhost`; each site is its own origin, the Console decides what it may serve |
| Object storage (SeaweedFS) | `https://<address>:9443/` | holds the published files; the Console signs upload URLs for this host, so the Ravi CLI publishes with no DNS |
| Capture browser | internal | Chromium for page thumbnails, in a container of its own (see below) |
| Resolver (CoreDNS) | internal | answers every `<site>.<pages-domain>` with the proxy, for the Console, the Pages runtime and the capture browser |

The domain:

- **Browsers must resolve each site to the address.** Add a wildcard record `*.<pages-domain>` in the DNS the people who
  open the pages use, or one hosts line per site. Nothing on this machine needs it.
- **Pick a name you control, or a private one** (`pages.ravi.internal`, `.internal` is reserved for private use). The
  installation's CA is then also allowed to sign for that domain and its subdomains, and still for no other DNS name: a
  stolen CA key cannot sign for a site with any other name (it can still sign for a literal IP address, see Limits).
- **Never a public suffix.** On a public TLD the domain needs at least three labels (`pages.example.com`, not
  `example.com`), and a name one label below a known shared suffix (`acme.com.br`, `acme.github.io`) is refused too. Under
  a private TLD (`.internal`, `.test`, `.lan`, `.localhost`, `.home.arpa`) it needs one label above the TLD
  (`acme.internal`, `pages.home.arpa`, never `home.arpa` itself). The domain is at most 190 characters, the Console's
  limit. The installer checks it before it changes anything on the host.
- **Known limit: the shared-suffix list is short, not the full Public Suffix List.** A three-label name under a shared
  suffix that is not on the list (`pages.duckdns.org`, for example) passes, and the CA may then sign for it. Pick a
  domain you control.
- The server certificate carries `*.<pages-domain>` next to the address. The capture browser trusts that certificate by
  its exact key (`RAVI_PAGES_BROWSER_TLS_SPKI`), not the whole CA.

How the pieces are separated:

- **The capture browser has a container of its own.** Chromium's sandbox needs user and network namespaces, and the seccomp
  profile that allows them (`chromium-seccomp.json`: `clone`, `unshare`, `setns`, `chroot`, ...) applies to every process
  of a container. So only the `capture` container gets it: it runs a Playwright browser server
  (`workers/pages/selfhost/capture-server.ts`), with no route out, no storage credentials and no access to the store. The
  Pages runtime connects to it and keeps Docker's default profile.
- **The capture browser also has a network of its own.** A Playwright browser server answers `GET /json` with its
  WebSocket path, so whoever reaches its port can drive the browser; the path is not a secret. Its `capture` network is
  internal and only the Pages runtime (which drives it) and the proxy (through which it opens sites; the browser maps
  every site host to the proxy's address there) join it. The Console, the scheduler, Keycloak, Postgres and the resolver
  cannot reach it, and the end-to-end run proves that for the Console and the scheduler.
- **The store has a network of its own.** SeaweedFS runs its master, volume and filer without authentication next to the S3
  gateway, so the store is on an internal `storage` network that only the proxy (which routes the S3 port alone) and the
  Pages runtime join. The Console reaches it like any client, through `https://<address>:9443`.

The Ravi CLI treats any host outside `ravi.page` as a custom Pages domain: `ravi pages read <url>` needs `--custom-domain`
for these sites.

The choice is made once: a run that resumes keeps the domain the files were generated with, and a different one is refused.
Port 9443 joins 443 and 8443 as a port only the people who administer the machine should reach; the store answers only
signed requests and the bucket is never public (the installer checks that an unsigned request for the bucket is refused).

## Messages

With `--pages-domain`, every site has a text conversation: the panel of the Pages toolbar and `<ravi-chat>` in a page. It
is answered by the Ravi agent of this machine, never by a model in the Console: the installer sets
`RAVI_PAGES_RAVI_CHAT_ENABLED=1` and keeps `RAVI_PAGES_AI_ENABLED=0` for the Console and Pages, so voice stays off. A
person's message (with the last messages of the conversation) goes to the agent as one request of the organization's
Library; the agent answers in a session of its own and the answer appears in the conversation. The request names who
asked, but the agent does not act as that person: it runs as an unknown sender from outside the machine, with no
capabilities and no tool that needs authority, so it answers without acting on their behalf. Reopening
the conversation shows the same exchange: it is stored in the Console's Postgres.

To turn it on for a site, as the user who runs the daemon, after `ravi login` and a model credential
(see [The Ravi daemon](#the-ravi-daemon)):

```
ravi agents create pages ~/ravi/pages
read -rs CLAUDE_TOKEN
printf '%s' "$CLAUDE_TOKEN" | ravi runtime providers claude configure --stdin --agents pages --label claude-oauth-pages --set-provider
unset CLAUDE_TOKEN
ravi agents requests pages on --execute
ravi daemon restart -m "pages takes requests"
ravi agents directory --json
ravi pages chat set <site> --project <project> --ravi-agent <installationId>/pages --execute
```

Use an agent made for the Pages (here `pages`), not `main`: every member who can chat on the site talks to it, and its
workspace instructions go to the model with each request, so they can show up in an answer. The agent needs its own
provider and a credential that allows it: the credential set up for `main` above covers only `main`, so the block gives
`pages` its own label (Claude shown, like above). Paste the same token you gave `main`. The label is separate, but the
token is not: both credentials read the one `CLAUDE_CODE_OAUTH_TOKEN`, so a different token here also replaces the
token `main` uses after the restart. `ravi agents directory --json` shows the installation id of this
machine next to the agent. The daemon looks for new requests every 30 seconds while an agent takes them, so an answer
can take up to that long plus the agent's turn. The conversation waits five minutes; a later answer is posted in it as a
new message. Turning requests on does not wake an idle daemon: until its next scheduled pull (up to the five-minute pin
interval) it does not look, and the same holds for a daemon that started before its `ravi login`. The restart in the
block makes it look right away; run it again after the first `ravi login` if the daemon was already running.

A site without an agent gets a notice instead of an answer. Only a member of the organization gets an answer; a guest
of a site gets a refusal and no request is sent. In a shared conversation a guest's earlier messages can still reach a
member's request as context, one line per message, each starting with `[convidado]`; a name cannot imitate another
author's mark.

Without `RAVI_PAGES_CHAT_ORIGIN` the conversation runs on the page's own origin, so the code of any page published on
the site acts as the person visiting it: it can read that person's private conversation and send in it. Publish only
pages you trust on a site with conversations on; an isolated chat origin is a follow-up.

`RAVI_PAGES_RAVI_CHAT_ENABLED` is optional: `upgrade.sh` accepts an installation made before it and leaves its files as
they are, so that installation keeps this chat off. To turn it on, add `RAVI_PAGES_RAVI_CHAT_ENABLED="1"` to
`secrets/console.env` and `secrets/pages.env`, then recreate those two containers so they read the new files (a restart
keeps the old environment):

```
sudo docker compose -p ravi-standalone -f /opt/ravi-standalone/compose.json up -d --force-recreate --no-deps console pages
```

## Backup

```
sudo ./deploy/standalone/backup.sh --out /root/ravi-standalone-backup.tar.gz
```

Before anything stops, `backup.sh` checks that the installation holds what its profile needs: `installation.json`,
`installed.json`, `compose.json`, `config/`, `secrets/` with the Console's `RAVI_AUTHORITY_SIGNING_KEY` and the Postgres and
Keycloak env files and CA, the Postgres and Keycloak data, and with Pages the store, the Pages runtime state and their env
files. Each of these must be the installation's own file or directory: one that is a symbolic link (or sits under one), or
a directory where a file should be, is refused, and so is any symbolic link in `config/` or `secrets/`. It also checks
that `verify-backup.py` is next to it (run `backup.sh` from the bundle) and that it can write in the archive's directory.
Then it notes which services run, stops them, writes one archive (mode 0600) with those files and `data/` (the `console`,
`workflow` and `keycloak` databases, Keycloak, and with Pages the store and the Pages runtime state), and starts again only
the services that ran, also when writing fails: a service you stopped before the backup stays stopped. A hard-linked file
is archived under each of its names as a regular file. Its `backup.json` records the root, the address, for every service
its image reference, the local id of that image and of the image its container ran, and the SHA-256 of every file. Before
the archive gets its name, `backup.sh` reads it back (`verify-backup.py`): the whole gzip stream, only files, directories
and links, every name in the installation layout, every file with the recorded SHA-256 and none missing or extra, the same
links and the same `backup.json`; an archive that does not match is not kept. If the services do not come back, the
archive is still read back and, when it matches, kept, and `backup.sh` fails saying the backup is good and the restart
is not. The SHA-256 of the archive goes to `<archive>.sha256`. The archive's directory must be owned by root and writable
by root only, so no other user can swap a name for a link while root writes there; `backup.sh` works inside that
directory, so renaming a directory above it does not move where the archive is written. The archive holds the secrets:
keep it like `secrets/`. It does not hold `logs/` nor the Ravi daemon state of the invoking user (`~/.ravi`). One backup,
certificate renewal or upgrade runs at a time on the host (a lock in `/run/ravi-standalone/`, a regular file of root's,
mode 0600, in a directory only root can open, mode 0700, both checked); a second one is refused before it changes
anything, so a daily renewal that falls during a backup exits 1 and runs again the next day. `backup.sh` and
`renew-tls.sh` also refuse while an upgrade attempt is open (see Upgrade, "The state of an attempt").

Before anything stops, `backup.sh` also refuses an installation whose root, `config/`, `secrets/` or `data/` is not
root's own with mode 0700, whose manifests or `compose.json` are not root's own or can be written by others, or whose
`secrets/console.env` does not hold one `RAVI_AUTHORITY_SIGNING_KEY` assignment with a quoted, non-empty value (the form
the installer writes). An installation that a backup took before these checks may be refused now: an installation made
on a host whose `/opt` has a default ACL has `secrets/` and `data/` 777 (see Upgrade for the `chmod`s that fix it).
`backup.sh --check-inputs` runs only these checks, without stopping anything and without the lock.

**Restoring is not supported by a command yet.** The backup is verified as above; a restore that puts it back and keeps the
Ravi daemons' authority documents valid is separate work.

The end-to-end workflow proves the backup on a fresh installation with Pages (`e2e/backup.sh`): the archive's mode, its
`.sha256`, `backup.json` with every service, a hard link archived under both names, `config/` and `secrets/` equal to the
installation's; the refusals of an existing archive or `.sha256`, a missing directory, a destination inside the root, a
`backup.sh` without `verify-backup.py`, another installation in the host record, an installation missing a file its
profile needs, a needed file that is a link to a file outside the root and a directory where a needed file should be,
each time with the same containers running since the same time; a second backup and a certificate renewal refused while a
backup runs; a tar that leaves a file out, whose archive is refused and not kept, and archives with a changed or an added
file refused by the check; a stopped service that stays stopped after a backup and after one whose writing fails; a good
archive kept when the services do not come back; and a directory above the destination renamed away by its owner during
the backup, with the archive in the directory that was checked. After it, the private page published before opens with
the owner's same login.

## Upgrade

```
sudo ./deploy/standalone/upgrade.sh --image-tar console.tar.gz [--pages-image-tar pages.tar.gz]
```

Run it from the bundle of the new version, with the image archives of that version (`--image` and `--pages-image` take
images already on the host, under a reference other than the installed one; nothing is pulled). It upgrades the
installation in place, forward only.

While the installation still runs and before it changes anything, `upgrade.sh` refuses when:

- the root is, holds or sits inside `/run/ravi-standalone` (the host lock) or `/var/lib/ravi-standalone` (the record of
  upgrades), compared after resolving links;
- the host record names another root, the root holds no finished installation, or an earlier upgrade is not closed (see
  "The state of an attempt");
- a backup, a certificate renewal or another upgrade runs (the same host lock as `backup.sh`: a regular file of root's,
  mode 0600, in a directory of root's, mode 0700, both checked);
- a service of the installation is not running, or not healthy when it has a health check;
- the installation does not hold what a backup needs: `backup.sh --check-inputs`, the checks a backup makes before it
  stops the services (every file its profile needs, no symbolic link on the way or in `config/` and `secrets/`, a
  regular file where one is needed, a `RAVI_AUTHORITY_SIGNING_KEY` with a value, the root, `config/`, `secrets/` and
  `data/` root's own and 0700, the manifests and `compose.json` root's own and not writable by others);
- this bundle changes anything other than the images of the Console and of Pages (`prepare.py --upgrade-plan`): another
  image of Postgres, Keycloak, the proxy or the Pages services, a derived file of `config/` (the Caddyfile, the jobs, the
  scheduler, the Postgres init script, the resolver, the capture seccomp profile) different from the installation's, a key
  of an env file or of a JSON file the installation lacks, a file it lacks, or one with another mode or owner. Keys the
  installation has and the bundle does not stay; nothing is regenerated. An installation made before the installer set
  every mode itself, on a host whose `/opt` has a default ACL, has `secrets/` and `data/` open (777) and
  `secrets/tls/openssl.cnf`, `server.csr` and `ca.srl` 666: the checks name them, and `chmod 700` on the two
  directories and `chmod 600` on the three files makes them pass;
- the Pages images given do not match the installation (Pages images for an installation without Pages, or none for one
  with Pages);
- a container runs an image other than the one its reference names now;
- the migrations of the new Console image do not start with the ones the database has applied, in the same order (their
  dates, as Drizzle records them);
- there is no room for the backup or for the new images, measured again after the new images are loaded.

Then it records every running image by its id, in `attempt.json` with the reference that named it, and keeps it on the
host with a tag of this attempt per service (`ravi-standalone-pin/<service>:<attempt>`). Neither the containers nor
`compose.json` change; the record is what lets "Going back by hand" start exactly those images, even when the new images
were loaded under the same tags. It also records the bundle it runs from and the SHA-256 of its helpers, which the way
back checks. A refusal after this step points every tag reference the new images moved back at the recorded image, reads
each one back, and removes the tags of the attempt; if a reference does not name its image again, it keeps the tags,
leaves the attempt open (`refused:tags-pending`) and prints the commands that finish it.

From here the installation is stopped, and nothing outside reaches it until the new version is accepted:

1. every container of the installation stops, and Docker must list none (a listing that fails is not a stop);
2. `backup.sh` takes a verified backup of the stopped installation into the attempt's directory (the services that ran
   were none, so it starts none), Docker must again list no container, and `upgrade.sh` checks the SHA-256 again;
3. the new `compose.json` replaces the old one; Postgres and Keycloak start with the same images as before; the Console
   migrations and the workflow schema setup run, and the database must then have every migration of the new image;
4. the services nothing outside reaches start, without the proxy (the published ports) and without the scheduler (the
   jobs): the Console and, with Pages, the Pages runtime, the capture browser, the store and the resolver. Each
   container must run the planned image (the new Console image for `console`, the new Pages image for `pages` and
   `capture`, and for the others the image it ran before), and the proxy and the scheduler must not run;
5. `installation.json` and `installed.json` get the new images and revision, and are read back;
6. the attempt is **accepted** (`accepted`, with the time in `attempt.json`): the new version is the installation now;
7. the scheduler and the proxy start, run their planned images, the Console answers `/login`, the identity provider its
   discovery document, and with Pages the store refuses an anonymous read; the attempt is `done`.

A failure in steps 1 to 5 stops every container of the installation again and starts nothing; nothing outside reached
the new version, so nothing was written to it from outside. A failure in step 7 stops nothing: the new version is the
installation and may already serve (`failed:after-accept`). In every case `upgrade.sh` prints the attempt and which
section to follow. **It never goes back by itself.**

### The state of an attempt

Each attempt is recorded outside the installation, in `/var/lib/ravi-standalone/upgrade/<attempt>/` (root only, mode
0700): `state`, `attempt.json` (the root, the bundle and the SHA-256 of its helpers, the images by id before and after,
the backup and its SHA-256, the authority epoch before the upgrade, whether a failed run confirmed its stop, the time of
the acceptance), the backup and its `.sha256`, the plan and the new Compose file (`compose.new.json`; the previous one is
in the backup). While an attempt is in any state other than `done`, `refused` or `restored`, `backup.sh`, `renew-tls.sh`
and `upgrade.sh` refuse to run. The state says what to do, also when `upgrade.sh` was killed or the host rebooted
mid-way and the state is not a `failed:` one (check what runs with `docker ps` first):

| State | The installation | Follow |
|---|---|---|
| `checking`, `refused:tags-pending` | runs as before; a tag it uses may name the new image (with no `pins` recorded yet, nothing was tagged) | "A refusal that left a tag behind" |
| `stopping`, `backing-up`, `failed:stopping`, `failed:backing-up` | stopped, its directory unchanged | "Starting again after a failure before the new version" |
| `migrating`, `starting`, `publishing`, and their `failed:` | stopped (or never accepted), its database or `compose.json` may be the new version's | "Going back by hand" (run again until it says restored) |
| `accepted`, `failed:after-accept` | the new version, maybe serving | "A failure after the new version was accepted" |

After a successful upgrade, keep the attempt's backup until you are sure of the new version, and with it the tags of the
attempt, which keep the previous images on the host; remove them together
(`docker rmi ravi-standalone-pin/<service>:<attempt>`).

Every block below is documented, not a command, and not a guarantee. Run it as root, in one shell, from the directory
that holds `deploy/` in the bundle the attempt ran from (two levels above `bundle.dir` in its `attempt.json`), with `A`
the attempt `upgrade.sh` printed. Each one first takes
the host lock and holds it until the shell exits, so no backup, renewal or upgrade runs while it decides and acts; only
then it reads the state of the attempt, and it does nothing in a state it does not handle. It stops at the first step that
fails (`set -euo pipefail`).

### A refusal that left a tag behind

```
set -euo pipefail
A=/var/lib/ravi-standalone/upgrade/<attempt>
install -d -m 0700 /run/ravi-standalone
test -d /run/ravi-standalone
test ! -L /run/ravi-standalone
test "$(LC_ALL=C stat -c '%u %a' /run/ravi-standalone)" = "0 700"
umask 077
exec 9>>/run/ravi-standalone/lock
chmod 0600 /run/ravi-standalone/lock
test -f /run/ravi-standalone/lock
test ! -L /run/ravi-standalone/lock
test "$(LC_ALL=C stat -c '%u %a' /run/ravi-standalone/lock)" = "0 600"
flock -n 9
case "$(cat "$A/state")" in checking | refused:tags-pending) ;; *) echo "not this section: the attempt is $(cat "$A/state")"; exit 1 ;; esac
refs="$(python3 -I -c 'import json,sys; [print(p["id"], p["ref"]) for p in json.load(open(sys.argv[1])).get("pins", {}).values() if "@" not in p["ref"]]' "$A/attempt.json")"
while read -r id ref; do
  [ -n "$id" ] || continue
  docker tag "$id" "$ref"
  test "$(docker image inspect --format '{{.Id}}' "$ref")" = "$id"
done <<<"$refs"
docker image ls --filter "reference=ravi-standalone-pin/*:$(basename "$A")" --format '{{.Repository}}:{{.Tag}}' | xargs -r docker rmi
echo refused >"$A/state"
```

### Starting again after a failure before the new version

The installation directory is as it was: only the images the references name may have moved (the new images were loaded
before the stop). It first stops what may still run (a stop that `upgrade.sh` could not confirm), and goes on only once
Docker lists no container of the installation.

```
set -euo pipefail
A=/var/lib/ravi-standalone/upgrade/<attempt>
install -d -m 0700 /run/ravi-standalone
test -d /run/ravi-standalone
test ! -L /run/ravi-standalone
test "$(LC_ALL=C stat -c '%u %a' /run/ravi-standalone)" = "0 700"
umask 077
exec 9>>/run/ravi-standalone/lock
chmod 0600 /run/ravi-standalone/lock
test -f /run/ravi-standalone/lock
test ! -L /run/ravi-standalone/lock
test "$(LC_ALL=C stat -c '%u %a' /run/ravi-standalone/lock)" = "0 600"
flock -n 9
case "$(cat "$A/state")" in stopping | backing-up | failed:stopping | failed:backing-up) ;; *) echo "not this section: the attempt is $(cat "$A/state")"; exit 1 ;; esac
attempt() { python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1]))
for k in sys.argv[2].split("/"): d=d[k]
print(d)' "$A/attempt.json" "$1"; }
ROOT="$(attempt root)"
compose() { docker compose -p ravi-standalone -f "$ROOT/compose.json" "$@"; }
test "$(sed -e 's:/\{2,\}:/:g' -e 's:\(.\)/$:\1:' /etc/ravi-standalone-root)" = "$ROOT"
compose stop
running="$(docker ps -q --filter label=com.docker.compose.project=ravi-standalone)"
[ -z "$running" ] || xargs docker stop <<<"$running"
running="$(docker ps -q --filter label=com.docker.compose.project=ravi-standalone)"
test -z "$running"
refs="$(python3 -I -c 'import json,sys; [print(p["id"], p["ref"]) for p in json.load(open(sys.argv[1])).get("pins", {}).values() if "@" not in p["ref"]]' "$A/attempt.json")"
while read -r id ref; do
  [ -n "$id" ] || continue
  docker tag "$id" "$ref"
  test "$(docker image inspect --format '{{.Id}}' "$ref")" = "$id"
done <<<"$refs"
compose up -d --wait --wait-timeout 420
docker image ls --filter "reference=ravi-standalone-pin/*:$(basename "$A")" --format '{{.Repository}}:{{.Tag}}' | xargs -r docker rmi
echo refused >"$A/state"
```

### Going back by hand

This puts back the backup that `upgrade.sh` took with the installation stopped, in the same root on the same host, with
the images it ran before, and closes the attempt only once every service runs its image of before and the Console
answers. Anything the new version wrote after the stop is lost (nothing outside reached it before the acceptance). It
does not handle an accepted attempt.

It can be run again: it records in the attempt where it is (`way-back.floor`, `way-back.moving`, `way-back.moved`). If it
stopped after the root moved aside (a service that did not start, a Console that did not answer), running it again does
not move anything: it puts back an extraction that did not finish, raises the epoch again from the recorded floor,
starts the services and checks them. Until it says the attempt is restored, the attempt stays open.

```
set -euo pipefail
A=/var/lib/ravi-standalone/upgrade/<attempt>
install -d -m 0700 /run/ravi-standalone
test -d /run/ravi-standalone
test ! -L /run/ravi-standalone
test "$(LC_ALL=C stat -c '%u %a' /run/ravi-standalone)" = "0 700"
umask 077
exec 9>>/run/ravi-standalone/lock
chmod 0600 /run/ravi-standalone/lock
test -f /run/ravi-standalone/lock
test ! -L /run/ravi-standalone/lock
test "$(LC_ALL=C stat -c '%u %a' /run/ravi-standalone/lock)" = "0 600"
flock -n 9

# 0. Under the lock: this attempt in a state this handles, this host's installation, the bundle of the attempt.
case "$(cat "$A/state")" in migrating | starting | publishing | failed:migrating | failed:starting | failed:publishing) ;; *) echo "not this section: the attempt is $(cat "$A/state")"; exit 1 ;; esac
attempt() { python3 -I -c 'import json,sys; d=json.load(open(sys.argv[1]))
for k in sys.argv[2].split("/"): d=d[k]
print(d)' "$A/attempt.json" "$1"; }
ROOT="$(attempt root)"
ASIDE="$ROOT.failed-upgrade-$(basename "$A")"
compose() { docker compose -p ravi-standalone -f "$ROOT/compose.json" "$@"; }
psql_console() { compose exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres -d console -Atc "$1"; }
test "$(sed -e 's:/\{2,\}:/:g' -e 's:\(.\)/$:\1:' /etc/ravi-standalone-root)" = "$ROOT"
for f in verify-backup.py raise-authority-epoch.sql; do test "$(sha256sum "deploy/standalone/$f" | cut -d' ' -f1)" = "$(attempt "bundle/sha256/$f")"; done

# 1. The backup is the one this attempt recorded and reads back whole.
(cd "$A" && sha256sum -c backup.tar.gz.sha256)
test "$(cut -d' ' -f1 "$A/backup.tar.gz.sha256")" = "$(attempt backup/sha256)"
W="$(mktemp -d -p "$A")"
tar -xzf "$A/backup.tar.gz" -C "$W" backup.json
python3 -I deploy/standalone/verify-backup.py "$A/backup.tar.gz" "$W/backup.json"
rm -rf "$W"

if [ ! -e "$A/way-back.moving" ]; then
  # 2. The highest authority epoch the version being left may have served: its documents and the column's default. The
  #    restored documents get an epoch above it (and above the one recorded before the upgrade, and the Unix time in
  #    minutes), recorded before anything moves. If it cannot be read, nothing more happens.
  test ! -e "$ASIDE"
  compose up -d --wait --wait-timeout 420 postgres
  left_max="$(psql_console 'select coalesce(max(epoch), 0) from authority_documents')"
  left_default="$(psql_console "select column_default from information_schema.columns where table_schema = 'public' and table_name = 'authority_documents' and column_name = 'epoch'")"
  python3 -I -c 'import re,sys,time
m, d, b = sys.argv[1:4]
if not m.isdigit(): sys.exit(f"the highest epoch read is {m!r}")
g = re.fullmatch(r"\(?\s*(\d+)\s*(?:\+\s*(\d+))?\s*\)?(?:::integer)?", d)
if not g: sys.exit(f"the default of the epoch column is {d!r}, not a number")
print(max(int(m), int(g[1]) + int(g[2] or 0), int(b) if b.isdigit() else 0, int(time.time()) // 60))' "$left_max" "$left_default" "$(attempt authorityEpochBefore)" >"$A/way-back.floor"
  sync "$A/way-back.floor"

  # 3. Nothing of the installation runs (a listing that fails stops here).
  compose down
  running="$(docker ps -q --filter label=com.docker.compose.project=ravi-standalone)"
  test -z "$running"

  # 4. The root moves aside (it is never deleted).
  : >"$A/way-back.moving"
  sync "$A"
  mv -T "$ROOT" "$ASIDE"
fi
floor="$(cat "$A/way-back.floor")"
case "$floor" in '' | *[!0-9]*) echo "the recorded floor is not a number"; exit 1 ;; esac

if [ ! -e "$A/way-back.moved" ]; then
  # 5. The backup is put back in the root's place (again, if an earlier run stopped half way: the root aside is kept).
  if [ ! -d "$ASIDE" ]; then
    rm -f "$A/way-back.moving"
    echo "the root did not move aside; run this block again"
    exit 1
  fi
  running="$(docker ps -q --filter label=com.docker.compose.project=ravi-standalone)"
  test -z "$running"
  rm -rf "$ROOT"
  install -d -m 0700 "$ROOT"
  tar --numeric-owner --same-owner -xzpf "$A/backup.tar.gz" -C "$ROOT" --anchored --exclude=backup.json
  install -d -m 0700 "$ROOT/logs"
  sync -f "$ROOT"
  : >"$A/way-back.moved"
  sync "$A"
fi

# 6. Every reference names again the image its service ran before the upgrade. Nothing of the installation runs (a run
#    again after step 7 failed finds it running), then only Postgres starts, every authority document gets an epoch
#    above the floor, the column's default too, and both are read back.
refs="$(python3 -I -c 'import json,sys; [print(p["id"], p["ref"]) for p in json.load(open(sys.argv[1]))["pins"].values() if "@" not in p["ref"]]' "$A/attempt.json")"
while read -r id ref; do
  [ -n "$id" ] || continue
  docker tag "$id" "$ref"
  test "$(docker image inspect --format '{{.Id}}' "$ref")" = "$id"
done <<<"$refs"
compose down
running="$(docker ps -q --filter label=com.docker.compose.project=ravi-standalone)"
test -z "$running"
compose up -d --wait --wait-timeout 420 postgres
sed -e "s/__EPOCH_FLOOR__/$floor/g" -e "s/__EPOCH_DEFAULT__/$((floor + 1))/g" deploy/standalone/raise-authority-epoch.sql \
  | compose exec -T postgres psql -v ON_ERROR_STOP=1 -q -U postgres -d console -f -
test "$(psql_console "select count(*) from authority_documents where epoch <= $floor")" = 0
test "$(psql_console "select column_default from information_schema.columns where table_schema = 'public' and table_name = 'authority_documents' and column_name = 'epoch'")" = "$((floor + 1))"

# 7. Everything starts with the images of before; every service must run its image of before and the Console must
#    answer, or the attempt stays open (run this block again).
compose up -d --wait --wait-timeout 420
python3 -I -c 'import json,subprocess,sys
pins, compose_file = json.load(open(sys.argv[1]))["pins"], sys.argv[2]
def out(*args): return subprocess.run(args, capture_output=True, text=True, check=True).stdout.split()
bad = []
for name, pin in sorted(pins.items()):
    ran = [out("docker", "inspect", "--format", "{{.Image}} {{.State.Running}}", c) for c in out("docker", "compose", "-p", "ravi-standalone", "-f", compose_file, "ps", "-aq", name)]
    if ran != [[pin["id"], "true"]]: bad.append(name)
sys.exit("not running on its image of before: " + ", ".join(bad) if bad else 0)' "$A/attempt.json" "$ROOT/compose.json"
address="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["address"])' "$ROOT/installed.json")"
code=""
for _ in $(seq 1 20); do
  code="$(curl -sS -o /dev/null -w '%{http_code}' --cacert "$ROOT/secrets/tls/ca.crt" -m 10 "https://$address/login" || true)"
  case "$code" in 200 | 302 | 303 | 307 | 308) break ;; esac
  sleep 3
done
case "$code" in 200 | 302 | 303 | 307 | 308) ;; *) echo "the Console answers '$code': the attempt stays open; run this block again"; exit 1 ;; esac
echo restored >"$A/state"
echo "restored; the root of the new version is kept in $ASIDE"
```

Step 6 points every tag reference back at the image it named before the upgrade (a reference by digest, as the
third-party images use, cannot move and is left as it is), so the restored `compose.json` starts exactly those images even
when the new version was loaded under the same tags; if the tags of the attempt were removed and those images pruned,
`docker tag` fails and nothing starts. Keep the root of the new version (`<root>.failed-upgrade-<attempt>`) until you no
longer need what it wrote; remove it by hand. Signing in and opening a page or a base you know is the check that it is
back.

### A failure after the new version was accepted

The new version is the installation (both manifests name it) and its proxy or scheduler may already serve. This starts
what is missing, checks what `upgrade.sh` checks before it says done (every service on its planned image, the Console's
`/login`, the identity provider's discovery document, and with Pages the store refusing an anonymous read) and only then
closes the attempt; otherwise the attempt stays open and the block can be run again. Going back from here would lose what
was written to the new version; it is not a procedure of this README.

```
set -euo pipefail
A=/var/lib/ravi-standalone/upgrade/<attempt>
install -d -m 0700 /run/ravi-standalone
test -d /run/ravi-standalone
test ! -L /run/ravi-standalone
test "$(LC_ALL=C stat -c '%u %a' /run/ravi-standalone)" = "0 700"
umask 077
exec 9>>/run/ravi-standalone/lock
chmod 0600 /run/ravi-standalone/lock
test -f /run/ravi-standalone/lock
test ! -L /run/ravi-standalone/lock
test "$(LC_ALL=C stat -c '%u %a' /run/ravi-standalone/lock)" = "0 600"
flock -n 9
case "$(cat "$A/state")" in accepted | failed:after-accept) ;; *) echo "not this section: the attempt is $(cat "$A/state")"; exit 1 ;; esac
ROOT="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["root"])' "$A/attempt.json")"
compose() { docker compose -p ravi-standalone -f "$ROOT/compose.json" "$@"; }
test "$(sed -e 's:/\{2,\}:/:g' -e 's:\(.\)/$:\1:' /etc/ravi-standalone-root)" = "$ROOT"
compose up -d --wait --wait-timeout 420
python3 -I -c 'import json,subprocess,sys
a, compose_file = json.load(open(sys.argv[1])), sys.argv[2]
new = {"console": a["newImages"]["console"]["id"], "scheduler": a["newImages"]["console"]["id"]}
if a["newImages"].get("pages"): new.update(pages=a["newImages"]["pages"]["id"], capture=a["newImages"]["pages"]["id"])
def out(*args): return subprocess.run(args, capture_output=True, text=True, check=True).stdout.split()
bad = []
for name, pin in sorted(a["pins"].items()):
    ran = [out("docker", "inspect", "--format", "{{.Image}} {{.State.Running}}", c) for c in out("docker", "compose", "-p", "ravi-standalone", "-f", compose_file, "ps", "-aq", name)]
    if ran != [[new.get(name, pin["id"]), "true"]]: bad.append(name)
sys.exit("not running on its planned image: " + ", ".join(bad) if bad else 0)' "$A/attempt.json" "$ROOT/compose.json"
address="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))["address"])' "$ROOT/installed.json")"
pages="$(python3 -I -c 'import json,sys; print((json.load(open(sys.argv[1])).get("pages") or {}).get("domain") or "")' "$ROOT/installed.json")"
probe() { # probe <url> <codes...>: the address answers one of the codes, within a minute
  local url="$1" code="" _
  shift
  for _ in $(seq 1 20); do
    code="$(curl -sS -o /dev/null -w '%{http_code}' --cacert "$ROOT/secrets/tls/ca.crt" -m 10 "$url" || true)"
    case " $* " in *" $code "*) return 0 ;; esac
    sleep 3
  done
  echo "$url answers '$code': the attempt stays open; run this block again"
  return 1
}
probe "https://$address/login" 200 302 303 307 308
probe "https://$address:8443/realms/ravi/.well-known/openid-configuration" 200
[ -z "$pages" ] || probe "https://$address:9443/pages/" 403
echo "done" >"$A/state"
```

### What the end-to-end workflow proves

`e2e/upgrade.sh`, on the installation the workflow built (at a root other than the default), with a Console image derived
from the installed one that adds a migration (a table and a row); the README's blocks run as written, with only the
attempt filled in:

- refusals with the installation unchanged (the same containers running since the same time, `compose.json` and both
  manifests byte for byte the same): `installation.json` replaced by a symbolic link, a `RAVI_AUTHORITY_SIGNING_KEY`
  without a value, and a new image whose migrations do not start with the database's shipped under the installed Console
  tag (the tag names the installed image again and no tag of the attempt is left); the same refusal when pointing the
  tag back fails (`retagPending` names that reference) and when the list of references cannot be made, which leave
  `refused:tags-pending` with the tags of the attempt kept and `renew-tls.sh` refused, then "A refusal that left a tag
  behind";
- a Docker listing that fails after the backup: no migration, `failed:backing-up` with the stop not confirmed, then
  "Starting again after a failure before the new version";
- a failure after the migration and the start of the internal services: the proxy and the scheduler were never started,
  no container runs, `failed:starting`, the backup matches its SHA-256 and reads back; `backup.sh` and `upgrade.sh` are
  refused while the attempt is open;
- "Going back by hand": refused from a bundle that lacks a helper and when the Docker listing fails, with the root not
  moved; a run whose last start leaves a service stopped, and one whose Console answers 500, leave the attempt open; run
  again, it does not move the root again and closes the attempt; the previous images run again, the new table is gone,
  and every authority document and the column's default are above an epoch the new version's database was given
  (40000000);
- while an upgrade runs, "Going back by hand" on its attempt stops at the lock and changes nothing;
- an upgrade whose Pages store answers 500 after the acceptance: the new version stays up, `failed:after-accept`; "A
  failure after the new version was accepted" leaves it open while the store answers 500, and closes it (`done`) once it
  answers as expected: the new migration and its row, every container on its planned image, the acceptance recorded,
  both manifests on the new images. After it, the page and the base published before read back with the owner's same
  login.

It does not exercise a kill or a reboot mid-way, an installation without Pages, nor a real reader of the authority
documents (the daemon's rule for a lower version with a higher epoch has its own test in
`src/cloud-auth/authority-reader.test.ts`).

## Why the address is made local

The browser, the Console container and the Ravi CLI of the same machine must all use one URL, because OIDC
compares the issuer byte for byte. On EC2 the public IP is NAT-ed: it is not on any interface, so the host could
not reach itself at it. When the address is not local the installer adds it to the loopback
(`ravi-standalone-address.service`) so the host answers for it; the Console container then reaches the IdP through
the host. The end-to-end workflow runs with `203.0.113.10` (TEST-NET-3) to exercise exactly that path.

## Layout (`/opt/ravi-standalone`)

```
installation.json   what was installed (address, origins, image, source revision, jobs)
installed.json      written last; its presence is "this host is installed"
compose.json        the Docker Compose project `ravi-standalone`
config/             Caddyfile, jobs.json, scheduler.mjs, postgres-init.sh (+ Corefile, chromium-seccomp.json with Pages)
secrets/            env files, realm.json, bootstrap.json, owner-password (and owner-password.shown, once printed), tls/ (0700, root)
data/               postgres, keycloak (+ s3, pages with Pages)
logs/               one log per installer step
```

Operate it with `docker compose -p ravi-standalone -f /opt/ravi-standalone/compose.json <command>`.

## The scheduler

On Vercel, `vercel.json` crons call the Console with `Authorization: Bearer <CRON_SECRET>`. Here the `scheduler`
service does the same. Its list is `config/jobs.json`, which `prepare.py` builds from the `jobs` of
`modules/*/module.json` for the modules of the open distribution that have a `path`. A job with a `worker`
belongs to Cloudflare and is not scheduled. Run one now:

```
docker compose -p ravi-standalone -f /opt/ravi-standalone/compose.json exec scheduler node /opt/standalone/scheduler.mjs --run bases.tick
```

Every call is one JSON line in `docker compose ... logs scheduler`: `job`, `path`, `status`, `ms`, and, when the
answer is not a 2xx, the `code` the Console gave. A call is waited for up to 330 s, above the longest budget a route
declares (300 s for calendar and knowledge, 60 s for bases and bugs); a job that is still running is not started again.

**A fresh installation logs `bugs.triage` as `503 triage_engine_not_configured` every minute, and that is
expected.** The bug triage engine calls a model, and nothing here has a key for one; the Console answers 503
without spending retries on the queued reports. To turn it on, add `RAVI_BUG_TRIAGE_API_BASE` and
`RAVI_BUG_TRIAGE_API_KEY` (and optionally `RAVI_BUG_TRIAGE_MODEL`) to `secrets/console.env` and run
`docker compose -p ravi-standalone -f /opt/ravi-standalone/compose.json up -d console`.

## Checks

```
python3 -m unittest discover -s deploy/standalone -p 'test_*.py'
node --test deploy/standalone/scheduler.check.mjs deploy/standalone/e2e/daemon-state.check.mjs
shellcheck -x deploy/standalone/install.sh deploy/standalone/bundle.sh deploy/standalone/renew-tls.sh deploy/standalone/backup.sh deploy/standalone/upgrade.sh deploy/standalone/e2e/backup.sh deploy/standalone/e2e/upgrade.sh deploy/standalone/e2e/ravi-release.sh deploy/standalone/e2e/daemon.sh deploy/standalone/e2e/daemon-offline.sh
```

`.github/workflows/standalone-e2e.yml` runs them, and the installer with Pages on a clean runner. `ci.yml` calls it, and
its Quality Gate requires it, when a change touches what the install depends on. It builds both images, installs at a
TEST-NET address, proves the store and the capture browser are reachable only by the services that need them, cuts the
containers off from the internet, signs in through the browser flows of `e2e/flows.mjs`, links the CLI of the checkout,
publishes a private page, reads it back, takes a thumbnail capture of it, creates a base with a row and reads it back,
runs the Bases job through the scheduler, renews the server certificate, reading the page with the CLI before and
after the proxy restarts, then takes a verified backup and reads the page again, then upgrades the installation to a derived Console image (`e2e/upgrade.sh`) and reads the page and the base again. Before the installer runs, the runner user gets a
Ravi CLI from a pinned signed release (`e2e/ravi-release.sh`), and the installer starts the daemon with it. The release
is a `next` pre-release, not the stable channel. Before anything from the release runs, the sha256 of its two tools and
of its manifest must match the values pinned in the workflow, its catalog must name that version as the head of `next`,
and its trust anchor must equal the one on `main`; `gh attestation verify` is not run (the pinned sha256 stand in for it).
`e2e/daemon.sh` then checks, after the install and again after PM2 and everything it runs is killed and the `pm2-<user>`
systemd unit brings them back: that the daemon process PM2 runs wrote its own readiness receipt after it started (a log
line of an earlier process does not count, and after the restart it is a new process); that the CLI and the running
daemon are exactly that release, with a verified identity, matching the CLI and not stale; that PM2 holds one `nats` and
one `ravi`, online; that NATS listens on `127.0.0.1:4222` only; that the daemon received `NODE_EXTRA_CA_CERTS` pointing at
the private CA; and, after the restart, that the unit is active with the PM2 daemon as its main process. It does not reboot
the runner, does not check that the daemon trusts the CA in a TLS call, and configures no model credential, so no agent
answers a turn. `e2e/daemon-offline.sh`, which refuses to run outside a GitHub-hosted runner because its rules are never
removed, then cuts the daemon's direct connections to the internet for the rest of the run: rules in the host's OUTPUT
chain drop what any process of the `pm2-<user>` unit's cgroup sends out of the interface of the IPv4 default route (the
script stops if there is more than one). Before the rules, the PM2 daemon, `nats` and the Ravi daemon must run as the
runner user in that cgroup, read from `/proc` at every check. A probe started under the same PM2, checked the same way,
reaches an outside address before the rules. After them, for each blocked probe: the unit's probe must time out and the
packet counter of the rule for the unit's TCP packets to that address and port must go up between a read just before it
and one just after (the counter shows packets of the unit that the rule dropped; it does not prove they were the probe's
own); then, as a separate control, a probe from the job's shell must reach the same address. The two run one after the
other, so the step does not prove the address was reachable at the very moment the unit's probe was cut, only right
after it. The Ravi daemon is ready and the same process (pid and start time) right after the cut and again after a
second blocked probe; after `pm2 restart ravi` a new process becomes ready, and the process read then is the one read at
the end. The general rule also counts the unit's packets it drops that the probe's rule does not match; the run prints
that number, without their destination. What is not cut: the loopback (NATS, the local Console address), the Docker
bridges, other interfaces and processes outside the unit, so a name the daemon looks up through the host's resolver can
still be resolved. The CI runner has no IPv6 default route, so the IPv4 way out is cut and nothing about IPv6 is proven
there (with an IPv6 route the same checks would run against an IPv6 address). It does not cover anything a turn with a
model would need. What it proves is the installer and these scripts with that pinned release: a change to the release
tools or to PM2 handling in `src/` is not proven by it.

## Limits

These are facts about today, not promises.

- **One image serves any address.** The origin is not a build input: the installer writes `RAVI_CONSOLE_ORIGIN` (and
  `NEXT_PUBLIC_CONSOLE_URL`, still read) into the environment of the Console container, so the same image archive can be
  installed at any address. The image is the open one (`Dockerfile.selfhost` builds the open distribution by default).
- **TLS** is a private CA: a 10-year CA and a 397-day server certificate. `sudo ./deploy/standalone/renew-tls.sh` signs a
  new server certificate (same key, same names) when fewer than 30 days are left (`--within-days`, `--force`) and restarts
  the proxy. Nothing runs it on a schedule yet. To schedule it, first copy it to a path only root can change, then schedule
  the copy, never the file in the unpacked bundle (its owner could edit what root runs):
  `install -o root -g root -m 0755 deploy/standalone/renew-tls.sh /usr/local/sbin/ravi-standalone-renew-tls`, and in root's
  crontab, for example daily, `/usr/local/sbin/ravi-standalone-renew-tls`. Copy it again after unpacking a newer bundle;
  the copy does not update itself. **Copy it again before the first upgrade:** a copy made before `upgrade.sh` existed
  does not read the record of upgrade attempts, so it would renew, and restart the proxy, on an installation an attempt
  left stopped. `--root` may end with a slash, and the host record is compared the same way. The
  CA itself is not renewed. The CA is
  constrained (a critical name constraint) to no DNS name that exists (with Pages: none outside the Pages domain), so a
  browser that trusts it, and this machine, would reject a certificate the CA key signed for any other site with a name.
  It is not constrained to the address:
  Bun, which runs the Ravi CLI, rejects any chain with an IP name constraint, so the CLI could not log in. What stays
  open is a certificate for an IP address, which matters only for an HTTPS service reached by a literal IP. The key
  stays in `secrets/tls/ca.key`, readable by root only.
- **Upgrades are forward only, and of the Console and Pages images only.** `upgrade.sh` refuses a bundle that changes
  anything else (third-party images, derived files, new keys or files), and it never goes back by itself: going back is
  the README procedure "Going back by hand", not a command. Restoring a backup is not a command either. The CI proves an
  upgrade to an image derived from the one it installed, not one release to the next. The backup is proven (see
  [Backup](#backup)); the services stop while the archive is written, and the daemon state in `~/.ravi` is not in it.
  The Ravi daemon is not upgraded by `upgrade.sh`.
- **Single tenant, and one installation per host.** One organization, created with one owner. The Compose project, ports 443 and 8443 (and 9443),
  the address unit and the Ravi processes belong to the host, so `/etc/ravi-standalone-root` names the one directory
  that owns them, and an installer started with another `--root` is refused before it changes anything. People are
  added by the operator (see "Adding people"); invite links, adding members by email and sharing a page with a new
  email are refused on this installation. An address that got a user without a sign-in before this (by a page or
  meeting shared with it) cannot be added by the command until that user is deleted; the command never takes it over.
  Running `install.sh` again after a removal or a role change in the Console stops at the `identity` step (see "Adding
  people"). The members screen has no action that adds a removed person back on this installation; an owner or admin
  does it through the Console API (`POST /api/console/settings/members/upsert` with the person's email and role, from a
  signed-in session).
- **The IdP port serves an allowlist: the admin console and the `master` realm are not on it.** Caddy lets through
  `/realms/ravi/*`, `/resources/*`, `/js/*` and `/robots.txt` to Keycloak and answers 404 to everything else. It also
  answers 404, before it looks at the list, to a path written in a form that the proxy and the server behind it could read
  differently: a `;` (it starts a path parameter in some servers), an encoded `/`, `\`, `.` or `%` (`%2F`, `%5C`, `%2E`,
  `%25`), a literal `\`, and a `.` or `..` segment. The proxy compares a decoded and cleaned copy of the path and sends
  Keycloak the original, and the routing Keycloak runs on keeps a `%2F` inside its segment and then resolves the `..`, so
  `/realms/ravi/a%2Fb/../../master/...` is under the allowlist for the proxy and would be read as the `master` realm there.
  Keycloak 26.8.1 refuses two of these forms by itself, and the end-to-end run measures both: a path with a `;` (400
  `invalidCharacter`) and a raw path with a `..` (400 `missingNormalization`). The proxy does not lean on that: it reads
  the path as the client wrote it, up to the `?`. A `%2F` in a query string, as in `redirect_uri=https%3A%2F%2F...`, is not
  touched, and a sign-in writes no path in these forms. The
  bootstrap admin of Keycloak has a random password that is only in `secrets/keycloak.env`
  (the installer does not print it). To use the admin console on purpose, add `/admin /admin/* /realms/master
  /realms/master/*` to the `@idp` line of `/opt/ravi-standalone/config/Caddyfile` and restart the proxy
  (`docker compose -p ravi-standalone -f /opt/ravi-standalone/compose.json restart proxy`). The file is only read when the
  proxy starts: **take them out and restart the proxy again** when you are done, or the admin console stays open.
  Keep ports 443 and 8443 (and 9443 with Pages) open to administrators only, as the Requirements say.
- **An agent answering a turn is not proven by the public workflow**, which configures no model credential. The daemon
  bring-up is (see [Checks](#checks)), on a GitHub runner, which already has Node.js and the tools the installer asks for;
  `e2e/bare-ubuntu-pm2.sh`, run by hand in a bare `ubuntu:24.04` container (its first lines say how), checks the apt
  packages, Node.js 18+, the pinned `nats-server` and NATS with JetStream under PM2 on a stock image. A real reboot is not
  proven by the workflow: it kills PM2 and starts its systemd unit again.
- **No Omni**: channels that go through it (WhatsApp) are not available. The daemon logs `Omni not configured`, which
  is expected here. `ravi doctor` reports the parts that are not set up (channels, model credential).
- **PM2 and NATS belong to the invoking user.** `nats-server` is installed in `/usr/local/bin` when the machine has
  none; removing it, the PM2 unit (`pm2-<user>.service`) and `~/.ravi` is manual.
