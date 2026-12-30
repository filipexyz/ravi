# Salas room host

The long-running process that owns the room registry of Ravi Salas and starts one Resenha voice worker per reserved
room. It has no database access: the Console runs every check and signs every order
(`scripts/salas-room-host.ts`, `src/server/console/salas/remote/`).

## What it needs

- **This checkout of `apps/console`**, with its dependencies installed (`bun install`). The unit runs
  `scripts/salas-room-host.ts`, which imports from `src/`, so copying only this directory is not enough.
- **Bun** at `/usr/local/bin/bun` (the path in `salas-room-host.service`).
- **A Python 3.11 or newer** environment (the worker uses `asyncio.timeout`) with the `livekit-api` package installed:
  the worker imports `livekit.api` (`voice/main.py`, `voice/resenha.py`), which the `livekit` package alone does not
  provide. The Resenha checkout has its own Python dependencies, installed in the same environment.
- **A Resenha checkout** whose `server` module the worker imports (`voice/main.py`, `voice/resenha.py`). It is not in
  this repository and this repository does not pin a version: use the one whose API `voice/resenha.py` calls.
- **A LiveKit server used only by this host.** At every start, before it serves anything, the host deletes every
  LiveKit room whose name is a lowercase UUID (`remote/livekit-admin.ts`, `remote/server.ts`) and refuses to start if one stays.
  Another application on the same LiveKit with UUID-named rooms would lose them on each start or restart
  (`Restart=on-failure` in the unit).

## Layout the unit expects

| Path | What |
|---|---|
| `/opt/salas-room-host/current` | the `apps/console` checkout (the unit's `WorkingDirectory`) |
| `/etc/salas-room-host/host.env` | required environment file |
| `/etc/salas-room-host/secrets.env` | required environment file, for the keys and secrets |
| `/etc/resenha.env` | optional environment file |
| user and group `ravi` | the identity the unit runs as |

The unit starts after `livekit.service` but does not start it.

## Environment

Required by `scripts/salas-room-host.ts`:

| Variable | What |
|---|---|
| `RAVI_SALAS_ORDER_PUBLIC_KEY` | base64 of the Ed25519 PEM public key that checks the Console's orders |
| `RAVI_SALAS_HOST_PRIVATE_KEY` | base64 of the Ed25519 PEM private key of this host |
| `RAVI_CONSOLE_API_URL` | the Console the host reports to |
| `RAVI_SALAS_WORKER_HOME` | `HOME` of the worker processes |
| `RAVI_SALAS_WORKER_PYTHON` | the Python of the environment above |
| `RAVI_SALAS_WORKER_DIR` | the directory that holds `voice/`, so `/opt/salas-room-host/current/deploy/salas-room-host` in the layout above |
| `RESENHA_DIR` | the Resenha checkout |
| `LIVEKIT_HTTP_URL`, `LIVEKIT_PUBLIC_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | the LiveKit server |

Optional: `OPENAI_API_KEY` and `ANTHROPIC_API_KEY` (passed to the workers only when set), `RAVI_SALAS_MAX_ROOMS`
(3 when unset) and `RAVI_SALAS_ROOM_HOST_PORT` (7890 when unset). Leave those two out of the file rather than empty: an
empty value counts as 0, so the host would take no rooms or listen on a port the system picks. The Console side has its own variables, listed in
`apps/console/.env.example`.

## Network

The host listens on `127.0.0.1` only. It answers `GET /healthz` and `POST /v1/enter`, `/v1/issue`, `/v1/end` and
`/v1/seat`. The Console calls `<RAVI_SALAS_ROOM_HOST_URL>/v1/...` (`remote/client.ts`), so when that URL ends in a path
such as `/rooms`, the TLS proxy in front has to remove that prefix before forwarding.

`/healthz` only says the HTTP server is up. The worker, and so the Resenha import, starts when a room is reserved: a
healthy host can still fail its first room.
