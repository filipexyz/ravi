# Ravi OS on Linux · installation preview

This preview creates an independent Ravi Bridge identity and serves the public installation ID through a Unix socket. It ships **without a desktop, human login, model or chat**. You can attach a separately authorized static desktop for installation checks. No example responses, private assets, simulator or fallback administrator session are included.

## Install from a reviewed commit

Use a fresh Linux x86-64 VPS, a dedicated operator account with an existing local Docker Engine and BuildKit, Bash, Git, coreutils, flock, curl and OpenSSH with local Unix socket forwarding. The build requires registry access and space for Docker layers. Runtime containers run offline. Use a private home directory on local disk and the same operator for every command. No global Bun, PM2 or Mac is required.

In an independent operator terminal set `SHA` to the full reviewed commit ID. Use an empty checkout directory.

```bash
git init -q ravi-os && cd ravi-os &&
git fetch --depth=1 https://github.com/filipexyz/ravi.git "${SHA:?set SHA}" &&
git checkout --detach FETCH_HEAD &&
test "$(git rev-parse HEAD)" = "$SHA" &&
integrations/os-linux/os install "$SHA"
```

The installer builds only committed paths, installs dependencies from the frozen lock and runs the packaged CLI's `bridge init`. It prints public enrollment material. Keep the state in `~/.local/share/ravi-os` private. Back it up as sensitive data. A second install refuses to replace it. A failed build leaves its printed staging directory for inspection. The commit pins source, not the upstream Bun image tag.

## Start with or without the desktop

Choose one foreground command in the checkout. For a package-only check use `integrations/os-linux/os serve`. To test the integrated desktop, point to the absolute path of a compatible, authorized static build **already on this VPS**. Do not transfer private files or place them inside the checkout.

```bash
UI=/absolute/path/to/dist
integrations/os-linux/os serve "$UI"
```

The directory must contain index.html and only browser-public files. This mount is read-only and never enters either image. A build expecting a simulator API or a general gateway login is incompatible. No credentials belong in the browser.

In a second VPS terminal from the same checkout, run the checks below. Stop serving with Ctrl+C and start again with the same command. Compare the ID before and after.

```bash
integrations/os-linux/os identity
integrations/os-linux/smoke
```

For a browser check, open this tunnel on your workstation with the verified operator SSH host. Substitute the absolute socket path printed by `serve`. Keep port 17413 and use a private workstation. Other local processes that reach the tunnel can read the public ID and UI.

```bash
ssh -NT -o StrictHostKeyChecking=yes -o ForwardAgent=no -o ExitOnForwardFailure=yes \
  -L 127.0.0.1:17413:/absolute/path/to/run/os.sock operator@vps
```

Visit http://127.0.0.1:17413/installation for the ID and availability. Without a UI, the root returns HTTP 503 with `UI_REQUIRED`. With a mounted build, check for `ui: true` and open http://127.0.0.1:17413/. The container user must be able to read the static files (UID 1000 when invoked by root). The server loads index.html and simple alphanumeric, underscore or hyphen asset names with js, css, svg, png, webp or woff2 extensions at the root and in assets/. The client can GET /installation and compare runtimeId with the terminal. It must respect chat=false. The UI receives neither state nor a general gateway. Close both foreground processes to stop access. No boot service is installed.

## Authorization boundary

An installation ID does not identify a human. The operator can preview a trusted Console enrollment with `integrations/os-linux/os check-enrollment /absolute/path/to/enrollment.json` (a readable public enrollment document). The canonical CLI checks the document against this runtime. Exit 3 is the dry run. This does not verify the issuer independently or apply the enrollment.

The next stage needs a matching Console client, reviewed pins, human membership, signed per-operation authorization, a verified tool ceiling and the isolated native provider. The operator configures that provider in the separately authorized runtime on the VPS using [the human bridge runbook](../../.ravi/specs/runtime/human-bridge/RUNBOOK.md). Keep the provider file and credential outside this checkout, build context and static directory. Never paste credentials in the desktop. This preview starts no executor and consumes no provider file. It cannot be unlocked by setting an environment variable. The preview tunnel must never be used as the restricted Console transport.

Before claiming a working chat, test two separately authorized conversations, distinct markers and history after a runtime restart, denial across owners, idempotent retry and revocation against a real provider. Unit tests alone do not establish that result.
