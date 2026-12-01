# Third-party notices for the WhatsApp sidecar

The sidecar (`sidecars/whatsapp`) is a separate program that the Ravi channel runner starts as a child process and talks
to over stdin/stdout. The rest of Ravi is MIT and does not link any code listed here.

## The binary is a GPL-3.0 combined work

`go.mau.fi/libsignal` is licensed under the GNU General Public License v3.0, and `go.mau.fi/whatsmeow` depends on it.
A statically linked `ravi-whatsapp-sidecar` binary therefore has to be distributed under GPL-3.0 terms:

- ship the GPL-3.0 text with the binary: the npm package carries it as `dist/sidecars/whatsapp/LICENSE-GPL-3.0` (the
  `LICENSE` file of `go.mau.fi/libsignal`, copied from the module cache at the pinned version), and the license files of
  every linked module under `dist/sidecars/whatsapp/licenses/`;
- make the corresponding source available: `dist/sidecars/whatsapp/SOURCE.md` names the exact commit, the repository
  and the command that rebuilds the binary. This directory holds the sidecar source, `go.mod` and `go.sum` pin every
  dependency, and `scripts/build-whatsapp-sidecar.sh` rebuilds the binary reproducibly;
- the binary and Ravi stay separate programs (arm's length, a documented JSON Lines protocol), so Ravi itself is not
  relicensed.

`go.mau.fi/whatsmeow` and `go.mau.fi/util` are MPL-2.0. The sidecar uses them as libraries and does not modify their
files, so nothing has to go back upstream.

## Linked modules

Generated from `go list -deps` at the pinned versions in `go.mod`. Regenerate it when `go.mod` changes.

| Module | License |
|---|---|
| `filippo.io/edwards25519` v1.2.0 | BSD-3-Clause |
| `github.com/beeper/argo-go` v1.1.2 | MIT |
| `github.com/coder/websocket` v1.8.15 | ISC |
| `github.com/dustin/go-humanize` v1.1.0 | MIT |
| `github.com/elliotchance/orderedmap/v3` v3.1.0 | MIT |
| `github.com/google/uuid` v1.6.0 | BSD-3-Clause |
| `github.com/mattn/go-colorable` v0.1.14 | MIT |
| `github.com/mattn/go-isatty` v0.0.24 | MIT |
| `github.com/ncruces/go-strftime` v1.1.0 | MIT |
| `github.com/petermattis/goid` v0.0.0-20261109124353-7cfa343ad0ab | Apache-2.0 |
| `github.com/remyoudompheng/bigfft` v0.0.0-20230129092748-24d4a6f8daec | BSD-3-Clause |
| `github.com/rs/zerolog` v1.35.1 | MIT |
| `github.com/vektah/gqlparser/v2` v2.5.27 | MIT |
| `go.mau.fi/libsignal` v0.2.3 | GPL-3.0 |
| `go.mau.fi/util` v0.11.1 | MPL-2.0 |
| `go.mau.fi/whatsmeow` v0.0.0-20261130145216-f669d7f55764 | MPL-2.0 |
| `golang.org/x/crypto` v0.59.0 | BSD-3-Clause |
| `golang.org/x/exp` v0.0.0-20261113113407-e3970619a1a4 | BSD-3-Clause |
| `golang.org/x/net` v0.62.0 | BSD-3-Clause |
| `golang.org/x/sync` v0.25.0 | BSD-3-Clause |
| `golang.org/x/sys` v0.50.0 | BSD-3-Clause |
| `golang.org/x/text` v0.44.0 | BSD-3-Clause |
| `google.golang.org/protobuf` v1.36.12 | BSD-3-Clause |
| `modernc.org/libc` v1.80.1 | BSD-3-Clause |
| `modernc.org/mathutil` v1.7.1 | BSD-3-Clause |
| `modernc.org/memory` v1.12.1 | BSD-3-Clause |
| `modernc.org/sqlite` v1.63.0 | BSD-3-Clause |
