# Proof on the AWS machine

> Paths in this file are relative to `apps/console/` of the `filipexyz/ravi` repository.

> Steps 1 to 6 also run by themselves, on a throwaway machine destroyed at the end: `proof/aws-proof` (README,
> "Prove it without anyone at the keyboard"). It is a fresh install only, without step 7.

The installer, on a plain Ubuntu 24.04 machine reached only by IP, gives five checks. The last column says what the
`Standalone E2E` workflow (`.github/workflows/standalone-e2e.yml`) already proves on a clean GitHub runner:

| Check | Evidence | Proven by `Standalone E2E` today |
|---|---|---|
| Console answers | without a session, `https://<ip>/` answers 307 to `https://<ip>/login?returnTo=%2F`, `https://<ip>/login` answers 307 to `/sign-in`, and `https://<ip>/sign-in` answers 307 to the IdP at `https://<ip>:8443/realms/ravi/protocol/openid-connect/auth` | `/login` as one of 200, 302, 303, 307 or 308 (`health`), and the browser reaching the IdP on port 8443 (`onboarding-ui`); the exact codes and targets, no |
| IdP answers | `https://<ip>:8443/realms/ravi/.well-known/openid-configuration` answers 200, and `https://<ip>:8443/admin/` answers 404 | the OpenID configuration and its issuer, yes (`health`); the 404 of `/admin/`, no |
| Onboarding | the owner signs in with the temporary password, is made to change it, and sees the organization | the forced change, the refusal of the old password and the return to the Console, yes (`onboarding-ui`); that the organization shows, no |
| Ravi linked | `ravi login` is approved in the Console and `ravi bases list` exits 0 | the approval only, with the CLI of the checkout (`pages-publish`); not `ravi bases list` |
| Agent turn | the `main` agent answers one turn, on the machine | no |

That workflow installs a Ravi from a pinned signed release, a `next` pre-release (`e2e/ravi-release.sh`: the tools and the
manifest checked against pinned sha256 and the trust anchor against `main`, without `gh attestation verify`), and the
installer starts the daemon with it (`e2e/daemon.sh`, on a GitHub runner, without a reboot and without a model
credential: the daemon receives `NODE_EXTRA_CA_CERTS` pointing at the private CA, and no TLS call of the daemon is
checked). Then `e2e/daemon-offline.sh` cuts the daemon's direct IPv4 connections out of the runner's default route
interface and checks that the daemon is ready at two reads and starts again under that cut; the loopback, the host's
resolver, other interfaces, processes outside the PM2 unit and IPv6 are not cut or not proven there (see the standalone
README).

Here the machine is a real EC2, the address is its Elastic IP, and Ravi comes from a signed release, checked as step 4
of docs/start/install.mdx says.

Not proven anywhere yet:

- the daemon coming back after a real reboot (the workflow kills PM2 and starts its systemd unit again);
- `ravi bases list` against a standalone Console;
- an agent turn on the machine: it needs a model credential, so only this runbook does it.

Each check goes into a `STATE.json` kept outside the repository (step 0 creates it), under `ec2.evidence`, with its
time and the exact command. **Never record the temporary
password, a token or a key.**

Run from your computer unless a step says "on the machine".

## 0. Before

- The AWS account is dedicated to the proof, or the conditions for a shared account are in place (README, "Before the
  first apply", step 0); the record below keeps which one as `ec2.accountMode`.
- The record: a directory only you can read (mode 0700), outside this public repository, with a `STATE.json` that is
  created only if it is not there yet, and the account choice written now. The block runs in a subshell, so your shell
  stays in the checkout for the next checks, and it stops before writing anything if the directory cannot be made or
  entered. It takes `MODE` from your shell when you set it (`dedicated` otherwise): in a shared account, run
  `MODE=shared-with-conditions` first. It refuses a record whose account choice differs (use another directory for a
  proof in another kind of account):

  ```sh
  (
    MODE="${MODE:-dedicated}"
    case "$MODE" in dedicated|shared-with-conditions) ;; *) echo "MODE must be dedicated or shared-with-conditions" >&2; exit 1 ;; esac
    mkdir -p ~/ravi-standalone-proof || exit 1
    chmod 700 ~/ravi-standalone-proof || exit 1
    cd ~/ravi-standalone-proof || exit 1
    [ -f STATE.json ] || echo '{"ec2":{"evidence":[]}}' > STATE.json || exit 1
    jq -e --arg m "$MODE" '(.ec2.accountMode // $m) == $m' STATE.json > /dev/null \
      || { echo "STATE.json is unreadable or records another account choice: use another directory" >&2; exit 1; }
    jq --arg m "$MODE" '.ec2.accountMode = $m' STATE.json > STATE.json.tmp && mv STATE.json.tmp STATE.json
  )
  ```
- `aws sts get-caller-identity --profile ravi-standalone` answers, and `terraform plan` in `deploy/aws/standalone` (from
  `apps/console`) shows the resources the README lists and nothing else. After step 1, the same `terraform plan` must show no
  changes.
- Pick the commit to prove, `SHA`: one that is already in `dev`, with `Standalone E2E` green in the `push` run of that
  commit (a pull request run can be the commit of a fork). Check it before anything uses it:
  `git fetch origin && git merge-base --is-ancestor "$SHA" origin/dev`, which fails for a commit outside `dev`. Everything that travels to the machine comes from
  that commit, so `deploy/standalone/install.sh`, `deploy/standalone/bundle.sh`,
  `deploy/standalone/e2e/flows.mjs` and `deploy/aws/standalone/proof/browser-tools.sh` have to be in it.
- A build machine with Docker for the Console image (linux/amd64, the machine's architecture).
- The Ravi release to install (its version, for example `3.261222.4`), which is separate from `SHA`: the Console comes
  from `SHA`, Ravi from a signed release.
- A throwaway Claude Code OAuth token for step 7 (`sk-ant-oat01-...`).

## 1. The machine

```sh
cd deploy/aws/standalone
terraform apply
terraform output public_ip
$(terraform output -raw ssh_command) 'cloud-init status --wait'
```

## 2. Send the installer and the image

The machine never holds a GitHub credential: everything travels from here.
`bundle.sh` packs the installer and the module manifests of the commit it runs in (no Console source, no secret). The
browser flows are not in it, because they run on a CI runner: `flows.mjs` and `browser-tools.sh` go alone, for step 6.
The commit is checked out in a worktree of its own, so that your checkout, with the Terraform state of step 1 in it,
stays where it is.

```sh
cd "$(git rev-parse --show-toplevel)"             # step 1 left you in deploy/aws/standalone
git worktree add --detach ../ravi-console-proof-src "$SHA"
cd ../ravi-console-proof-src/apps/console
deploy/standalone/bundle.sh                       # prints ravi-standalone-<commit>.tar.gz
docker build --platform linux/amd64 -f Dockerfile.selfhost -t ravi-console:release .
docker save ravi-console:release | gzip > console.tar.gz
scp -i ~/.ssh/ravi_standalone_ed25519 ravi-standalone-<commit>.tar.gz console.tar.gz \
  deploy/standalone/e2e/flows.mjs deploy/aws/standalone/proof/browser-tools.sh ubuntu@<ip>:
```

When the proof is over, `git worktree remove --force ../ravi-console-proof-src` from your checkout.

The image is built here from the worktree of `$SHA`, so what goes to the machine is what you checked out. There is no
CI artifact for it in this public repository yet. If one is added later, the proof must first check that the run is the
right one (`gh run view <run-id> -R filipexyz/ravi --json headSha,event,headBranch` gives `$SHA`, `push` and `dev`)
and compare the image digest before `sudo install.sh` loads it: a pull request run can upload an artifact with the same
name. Until then, that path is not implemented and not part of this proof.

## 3. Ravi: check on your computer, install on the machine

The installer never installs the Ravi CLI: without one for the user that runs `sudo`, it stops before it changes
anything ("no Ravi CLI found").

On your computer (it has `gh`; the machine has no GitHub credential and no `gh`), do steps 1 to 4 of "Install the CLI" in
`docs/start/install` for the release you picked: download its files for `linux-x64-gnu` into an empty directory, check
the trust anchor, and verify both tools with `gh attestation verify`, their `tool-sha256` against the Prepare log and the
approval of the run. Then send that directory, as checked, to the machine:
`scp -i ~/.ssh/ravi_standalone_ed25519 -r <directory> ubuntu@<ip>:ravi-release`.

On the machine, as the `ubuntu` user: install Bun from [bun.sh](https://bun.sh) (it goes to `~/.bun/bin`), then run
step 5 of that page. The two programs are read from `~/ravi-release`, so that is the directory these commands run in:

```sh
export PATH="$HOME/.bun/bin:$PATH"
install -m 600 ~/ravi-release/ravi-trust-anchor.json ~/.ravi-release-trust-linux-x64-gnu.json
cd ~/ravi-release
bun --no-install --no-env-file --config=/dev/null ravi-stage-from-dir.js ~/ravi-release --version <version>
bun --no-install --no-env-file --config=/dev/null ravi-bootstrap.js --next --fresh --execute
export PATH="$HOME/.ravi/distribution/current/bin:$PATH"
ravi --version
```

Stop there: the standalone installer brings its own NATS and starts the daemon, so neither Omni nor `ravi setup` is
needed. The shell is still in `~/ravi-release`; step 4 goes back to the home directory, where step 2 sent the bundle.

(`install.sh --skip-ravi` installs the Console without Ravi; then the onboarding of step 6 still runs, but its Ravi link and step 7 cannot.)

## 4. Install, on the machine

In the same shell as step 3: its `PATH` has the Ravi of step 3, which `ravi daemon status` below needs. `sudo` does not
pass that `PATH` on; `install.sh` finds Ravi through a login shell of the user that ran `sudo`. Step 2 sent the bundle
and the image to the home directory:

```sh
cd "$HOME"
mkdir "$HOME/ravi-standalone" && tar -xzf "$HOME/ravi-standalone-<commit>.tar.gz" -C "$HOME/ravi-standalone"
sudo "$HOME/ravi-standalone/deploy/standalone/install.sh" --image-tar "$HOME/console.tar.gz" --owner-email <owner-email>
```

The address is the machine's public IPv4, read from the instance metadata. The installer prints the Console URL and the
temporary password once; the password is also in `/opt/ravi-standalone/secrets/owner-password`, readable by root. After
the Console it starts the Ravi daemon (PM2, NATS on `127.0.0.1:4222`) and waits for the daemon's own `Daemon ready`;
`--skip-daemon` would skip that. Check it as the user that ran `sudo`, with the `PATH` of step 3: `ravi daemon status`.

The bundle and `--image-tar` are the path the `Standalone E2E` workflow runs on a CI runner,
and the image serves any address. What CI does not have is this machine: its Node.js, its metadata service, its disk
and a real reboot. If `install.sh` stops, `/opt/ravi-standalone/logs` has one log per
step, and the same command can be run again.

## 5. Console and IdP answer

Without a session cookie, each request answers with its first response; curl does not follow it:

```sh
curl -sk -o /dev/null -w '%{http_code} %{redirect_url}\n' https://<ip>/          # 307 https://<ip>/login?returnTo=%2F
curl -sk -o /dev/null -w '%{http_code} %{redirect_url}\n' https://<ip>/login     # 307 https://<ip>/sign-in
curl -sk -o /dev/null -w '%{http_code} %{redirect_url}\n' https://<ip>/sign-in   # 307 https://<ip>:8443/realms/ravi/protocol/openid-connect/auth?...
curl -sk -o /dev/null -w '%{http_code}\n' https://<ip>:8443/realms/ravi/.well-known/openid-configuration   # 200
curl -sk -o /dev/null -w '%{http_code}\n' https://<ip>:8443/admin/                                       # 404: the Keycloak admin console is not served
```

Where each answer comes from: `/` is not a public path, so `src/proxy.ts` sends it to `/login` with `returnTo` set to the
path asked for. `/login` with sign-in configured and no notice calls `redirect()` to `/sign-in` (`src/app/(auth)/login/page.tsx`,
`src/lib/auth/return-to.ts`; `/projects` is the default return, so it adds no query). `/sign-in` starts the OIDC login and
redirects to the IdP's authorization endpoint (`src/app/(auth)/sign-in/route.ts`). All three are Next.js temporary
redirects, 307. A `/login?auth=missing-config` target from `/` means the Console's OIDC configuration is missing or invalid.

## 6. Onboarding and the Ravi link, on the machine

Onboarding is the `onboarding-ui` step of `.github/workflows/standalone-e2e.yml`, and the approval of `ravi login` is the
one inside its `pages-publish` step; `ravi bases list` is not in the workflow. They need a browser, and
Playwright 1.64.1 needs Node.js 20 or newer, while the installer leaves the distribution's Node.js 18 for PM2 (and the
daemon has to keep it). `browser-tools.sh` brings a Node.js of its own (the official release, checked against a pinned
SHA-256), Playwright and Chromium, all under `~/ravi-proof`, and ends by loading a page in a headless Chromium. CI runs
it on a bare `ubuntu:24.04` (`console-standalone-proof-tools.yml`), the failure it avoids included. Once, as the user that ran
`sudo`:

```sh
chmod +x ~/browser-tools.sh && ~/browser-tools.sh ~/flows.mjs
```

Onboarding. `NEW_PASSWORD` is the password the owner will keep: choose it, hand it to the owner, and nothing records it.

```sh
export PATH="$HOME/ravi-proof/node/bin:$PATH"
IP=<ip>; OWNER_EMAIL=<owner-email>
OWNER_PASSWORD="$(sudo cat /opt/ravi-standalone/secrets/owner-password)"
read -rs NEW_PASSWORD
SPKI="$(openssl s_client -connect "$IP:443" </dev/null 2>/dev/null | openssl x509 -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64)"
cd ~/ravi-proof/pw
ORIGIN="https://$IP" OWNER_EMAIL="$OWNER_EMAIL" OWNER_PASSWORD="$OWNER_PASSWORD" NEW_PASSWORD="$NEW_PASSWORD" \
  SPKI="$SPKI" OUT_DIR=~/ravi-proof/evidence/browser STORAGE_STATE=~/ravi-proof/owner-session.json node flows.mjs onboarding
```

The link, in the same shell, as the CI does it: `ravi login` waits in the background for its code to be approved, and the
code is read from what it printed.

```sh
export PATH="$HOME/.ravi/distribution/current/bin:$HOME/.bun/bin:$PATH" NODE_EXTRA_CA_CERTS=/usr/local/share/ca-certificates/ravi-standalone.crt
ravi login --console "https://$IP" --no-open >~/ravi-proof/ravi-login.out 2>&1 &
login_pid=$!
code=""
for _ in $(seq 1 60); do
  code="$(sed -n 's/^Code: //p' ~/ravi-proof/ravi-login.out | head -n 1)"
  [ -n "$code" ] && break
  sleep 1
done
cat ~/ravi-proof/ravi-login.out
(cd ~/ravi-proof/pw && ORIGIN="https://$IP" SPKI="$SPKI" USER_CODE="$code" OUT_DIR=~/ravi-proof/evidence/browser \
  STORAGE_STATE=~/ravi-proof/owner-session.json node flows.mjs approve)
wait "$login_pid"
```

(To approve by hand instead: open the URL `ravi login` printed in a browser, sign in as the owner and approve the code.)
Then:

```sh
ravi whoami --console "https://$IP" --json
ravi projects create standalone --name Standalone --console "https://$IP" --execute --json
ravi bases list --project standalone --console "https://$IP" --json
```

## 7. The agent turn, on the machine

The daemon is already running (step 4); it needs a model credential. These are the commands of the installer's README,
"The Ravi daemon":

```sh
read -rs CLAUDE_TOKEN
printf '%s' "$CLAUDE_TOKEN" | ravi runtime providers claude configure --stdin --set-provider
unset CLAUDE_TOKEN
ravi agents set main provider claude
ravi daemon restart -m "main uses claude"
ravi sessions send main "Answer with the word ready." -a main -w
```

No CI runs a turn on a standalone install (the daemon is brought up in CI, see the top of this file): this is the
first place a turn runs. If the turn is interrupted or fails after `agents set`, start with `ravi daemon logs --tail 60`.

## 8. Record

One line per check, from the computer that holds `STATE.json` (the directory of step 0). `now|todate` is the
time; `result` is what was observed, never a secret:

```sh
cd ~/ravi-standalone-proof
jq --arg ip "<ip>" '.ec2.ip = $ip' STATE.json > STATE.json.tmp && mv STATE.json.tmp STATE.json
jq '.ec2.onboarding = true
    | .ec2.evidence += [{check: "onboarding", at: (now|todate), command: "node flows.mjs onboarding", result: "<what you saw>"}]' \
  STATE.json > STATE.json.tmp && mv STATE.json.tmp STATE.json
```

Use `.ec2.raviLinked` for the link (`ravi bases list` exit code) and `.ec2.agentTurn` for the turn. The account choice
is already recorded in step 0.

## 9. Clean up and stop paying

From your computer, copy back what you want to keep:
`scp -i ~/.ssh/ravi_standalone_ed25519 -r ubuntu@<ip>:ravi-proof/evidence .`. Then, on the machine,
`rm -rf ~/ravi-proof ~/ravi-release ~/.cache/ms-playwright`: they hold the browser tools, the screenshots, the release
files, the signed-in session of the owner (`owner-session.json`), which should not stay on the disk, and the Chromium
that Playwright downloads to its default cache. The system packages that `playwright install --with-deps` added stay
installed; they go away only when `terraform destroy` below removes the machine.

Back on your computer, in the checkout that holds the Terraform state of step 1 (`deploy/aws/standalone`, not the proof
worktree), `terraform destroy` removes the machine **and its data**. To keep it, stop the instance (see the README).

## If something fails

| Symptom | Cause and fix |
|---|---|
| `curl` times out | your IP changed: `terraform apply` rewrites the security-group rules |
| `ravi login` fails with 401 or a fetch error | the local CA is not trusted: `NODE_EXTRA_CA_CERTS` as above |
| `flows.mjs` says Playwright requires Node.js 20 | this shell lacks `~/ravi-proof/node/bin` in its `PATH` |
| `flows.mjs` stops at the sign-in page | `SPKI` is stale after a reinstall: compute it again |
| `install.sh` says it is already installed | by design: it never writes over an installation. Use a new machine |
| the daemon is not ready after the install | on the machine: `ravi daemon logs --tail 60` and `pm2 ls` |
| the turn is interrupted | no credential, or the daemon was not restarted after `agents set` |
