#!/usr/bin/env bash
# Runs the secret-store tests that need a REAL Secret Service (the Linux `secret-tool`): a throwaway session bus and a
# disposable keyring unlocked with a throwaway password, synthetic data only. Meant to run inside `dbus-run-session`.
set -euo pipefail
export XDG_RUNTIME_DIR="$(mktemp -d)"
export HOME="$(mktemp -d)"
# GLib honors XDG_DATA_HOME over HOME: pin it so the keyring files stay in the disposable home.
export XDG_DATA_HOME="$HOME/.local/share"
eval "$(printf '%s' 'ravi-ci-throwaway-keyring' | gnome-keyring-daemon --unlock --daemonize --components=secrets)"
export RAVI_REAL_SECRET_SERVICE=1
bun test src/cloud-auth/secret-service.real.test.ts --timeout 60000
