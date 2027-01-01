# Ravi Console

Ravi Console is the web control plane for one [Ravi](https://github.com/filipexyz/ravi) installation: organizations and members, projects, typed data in Bases, Pages, connectors, MCP bridges, knowledge, meetings and the agent inbox. It runs single-tenant, on a machine you control.

**Status: in migration.** The Console lives in `apps/console` of the Ravi repository, imported from a private repository by a reviewed manifest and without its history. Interfaces, install steps and module boundaries can still change.

## What is in this distribution

The open modules, each declared in `modules/<id>/module.json` with `"distribution": "oss"`:

| Module | What it does |
|---|---|
| `core` | Organizations, members, invites, projects, audit and API keys |
| `identity` | Browser sessions and identity provider links |
| `access` | Access grants and access requests |
| `bases` | Typed tables, views, rows, charts and row subscriptions |
| `pages`, `page-chat` | Sites, routes, releases and comments; the voice and text agent on a Page |
| `library-artifacts` | Artifacts, versions, assets and the library of skills, themes and widgets |
| `connectors`, `mcp` | Provider connections, consent and tool policies; MCP bridges and OAuth |
| `knowledge`, `meetings`, `calendar` | Knowledge sources and retrieval; meeting recordings and transcripts; calendar sync |
| `agent-inbox`, `traces`, `usage`, `vault` | The agent inbox, runtime traces, the usage ledger and the credential inventory of local installations |
| `mail`, `salas`, `bugs`, `ravi-link` | Mail, voice-room profiles, bug reports, and the link between a Ravi installation and the Console |

## Install (standalone)

One installer sets up the Console, a local identity provider (Keycloak), Postgres, a scheduler, Caddy and the Ravi daemon on one Linux machine, reached by IP, with no DNS. The full procedure, requirements (Linux amd64 with systemd, 2 vCPU, 8 GiB of RAM, 20 GiB of disk, outbound internet during the install) and limits are in [`deploy/standalone/README.md`](deploy/standalone/README.md). The steps, from a checkout of this tree with the changes committed (the build machine needs Docker, Git and `python3`):

```
docker build -f Dockerfile.selfhost -t ravi-console:release .
docker save ravi-console:release | gzip > console.tar.gz
deploy/standalone/bundle.sh ravi-standalone.tar.gz
scp ravi-standalone.tar.gz console.tar.gz <user>@<machine-ip>:
```

Then, on the machine, with `<machine-ip>` replaced by the address the browser will use and `OWNER_EMAIL` set to the owner's address (without `--owner-email` the installer uses its own placeholder):

```
mkdir ravi-standalone && tar -xzf ravi-standalone.tar.gz -C ravi-standalone
sudo ravi-standalone/deploy/standalone/install.sh --image-tar console.tar.gz --address <machine-ip> --owner-email "$OWNER_EMAIL"
```

Sign-in uses the local OIDC provider. The code still contains the WorkOS adapter used by the hosted service; making the identity path free of WorkOS by default is ongoing work.

## What is not here

Modules that are not part of this distribution: `billing`, `channels`, `cloud-agents`, `managed-runtime`, `metrics` and `platform` (their manifests say `"distribution": "cloud"`). Their code is in this repository, under the same MIT license, and the hosted service runs it; what the repository does not hold is an operator's own configuration (hosts, addresses, credentials). The committed composition root is the open one: a hosted build composes the cloud root first (`bun scripts/modules/generate.ts --distribution cloud`), as CI does in "Console app (cloud distribution)". The open image (`Dockerfile.selfhost`) deletes every file their manifests claim before it builds (`bun run modules:prune`), and the standalone bundle (`deploy/standalone/bundle.sh`) carries only the open modules' manifests, so neither installs them. A development checkout (`bun run dev`) still has their files until you prune a throwaway copy.

What the standalone installation by IP does not set up, although the code may be here:

- Pages without a domain for its sites. With `--pages-domain`, the standalone installer runs the self-hosted Pages runtime (`workers/pages/selfhost`), its object storage and a capture browser; see `deploy/standalone/README.md#pages`. The browsers that open the sites need a DNS record (or hosts lines) for that domain.
- Restore and removal of an installation. A verified backup is in
  [`deploy/standalone/README.md#backup`](deploy/standalone/README.md#backup), and an in-place upgrade of the Console and
  Pages images in [`deploy/standalone/README.md#upgrade`](deploy/standalone/README.md#upgrade).

## Development

You need [Bun](https://bun.sh) and Docker. The full sequence (local Postgres, migrations, sign-in for development) is in [CONTRIBUTING.md](CONTRIBUTING.md#set-up).

## Security

To report a vulnerability, use the private channel described in the Ravi [security policy](https://github.com/filipexyz/ravi/blob/dev/SECURITY.md) and keep details out of public issues. The channel is for reporting; whether that policy covers standalone installations is still to be decided.

## License

The Console code is released under the [MIT License](LICENSE), copyright FILIPE LABS LTDA. The bundled WOFF2 fonts in [src/app/_fonts/](src/app/_fonts/) are licensed under the SIL Open Font License 1.1 (OFL-1.1) and are excluded from the MIT grant. Third-party dependencies retain their own licenses. See [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

The MIT License does not grant rights to the Ravi name or logo.
