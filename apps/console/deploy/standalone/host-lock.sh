# shellcheck shell=bash
# Sourced by backup.sh and upgrade.sh, and copied into renew-tls.sh (which also runs as a single file): the host lock they
# share, the record of upgrade attempts they respect, and where an installation may not live. Each caller defines
# fail <message>, which prints and exits.

RAVI_RUN_DIR=/run/ravi-standalone
RAVI_LOCK="$RAVI_RUN_DIR/lock"
RAVI_STATE_BASE=/var/lib/ravi-standalone
RAVI_UPGRADES="$RAVI_STATE_BASE/upgrade"

# open_host_lock: fd 9 is the lock file, a regular file of root's, mode 0600, in a directory of root's, mode 0700. No other
# user can open it, so none can hold it and stall a backup, a renewal or an upgrade; its mode does not depend on the umask
# or on an ACL of the host.
open_host_lock() {
  install -d -m 0700 "$RAVI_RUN_DIR" || fail "could not create $RAVI_RUN_DIR. Nothing was changed."
  check_lock_dir
  [ ! -L "$RAVI_LOCK" ] || fail "$RAVI_LOCK is a symbolic link. Nothing was changed."
  local mask
  mask="$(umask)"
  umask 077
  exec 9>>"$RAVI_LOCK"
  umask "$mask"
  chmod 0600 "$RAVI_LOCK" || fail "could not set the mode of $RAVI_LOCK. Nothing was changed."
  check_lock_file
}

# check_lock_dir / check_lock_file: by kind (-d, -f, -L) and by number (stat), not by the words of stat %F, which depend
# on the locale and say "regular empty file" for an empty one.
check_lock_dir() {
  if [ ! -d "$RAVI_RUN_DIR" ] || [ -L "$RAVI_RUN_DIR" ] || [ "$(LC_ALL=C stat -c '%u %a' "$RAVI_RUN_DIR")" != "0 700" ]; then
    fail "$RAVI_RUN_DIR is not root's own 0700 directory. Nothing was changed."
  fi
}
check_lock_file() {
  if [ ! -f "$RAVI_LOCK" ] || [ -L "$RAVI_LOCK" ] || [ "$(LC_ALL=C stat -c '%u %a' "$RAVI_LOCK")" != "0 600" ] \
    || ! [ /proc/self/fd/9 -ef "$RAVI_LOCK" ]; then
    fail "$RAVI_LOCK is not root's own 0600 regular file on fd 9. Nothing was changed."
  fi
}

# take_host_lock [inherit]: one backup, certificate renewal or upgrade at a time on this host, without waiting. An upgrade
# holds the lock for its whole run and calls backup.sh with it on fd 9 (RAVI_STANDALONE_LOCK_FD=9): only backup.sh passes
# "inherit", and then the inherited descriptor is used when it is the lock file itself, in the directory as checked, since
# reopening would contend with the upgrade's own lock. Its open attempt is the upgrade's own.
take_host_lock() {
  if [ "${1:-}" = inherit ] && [ "${RAVI_STANDALONE_LOCK_FD:-}" = 9 ] && [ -e /proc/self/fd/9 ] && [ /proc/self/fd/9 -ef "$RAVI_LOCK" ]; then
    check_lock_dir
    check_lock_file
    flock -n 9 || fail "another backup, certificate renewal or upgrade is running on this host. Nothing was changed."
    return 0
  fi
  open_host_lock
  flock -n 9 || fail "another backup, certificate renewal or upgrade is running on this host. Nothing was changed."
  refuse_open_upgrade
}

# refuse_open_upgrade: an upgrade that did not finish leaves its attempt open; nothing else runs on the installation until
# the README's steps close it.
refuse_open_upgrade() {
  local state
  for state in "$RAVI_UPGRADES"/*/state; do
    [ -f "$state" ] || continue
    case "$(cat "$state")" in done | refused | restored) ;; *) fail "the upgrade in ${state%/state} is not closed (state: $(cat "$state")); see the README, Upgrade, \"The state of an attempt\". Nothing was changed." ;; esac
  done
}

# refuse_overlap <root>: the installation may not be, contain or be inside the lock's directory nor the directory where
# upgrades are recorded; moving or restoring the root would carry them along. Compared after resolving links and `..`,
# with a slash after each path, so a sibling with a longer name is not taken for a descendant.
refuse_overlap() {
  local root other
  root="$(realpath -m -- "$1")"
  root="${root%/}/"
  for other in "$RAVI_RUN_DIR" "$RAVI_STATE_BASE"; do
    other="$(realpath -m -- "$other")"
    other="${other%/}/"
    case "$root" in "$other"*) fail "the installation $1 is or is inside $other. Nothing was changed." ;; esac
    case "$other" in "$root"*) fail "$other is inside the installation $1. Nothing was changed." ;; esac
  done
}
