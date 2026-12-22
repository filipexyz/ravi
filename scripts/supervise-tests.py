"""Supervise one bun test. Reclaim private storage only with kernel descendant accounting."""
import ctypes
import errno
import os
import secrets
import select
import shutil
import signal
import subprocess
import stat
import sys
import time
from pathlib import Path


def adopt_descendants():
    # This launcher has exactly one child. On Linux, even a double fork
    # followed by setsid is reparented here when its intervening parents die.
    if sys.platform != "linux":
        return f"no child subreaper on {sys.platform}"
    try:
        libc = ctypes.CDLL(None, use_errno=True)
        pr_set_child_subreaper = 36
        if libc.prctl(pr_set_child_subreaper, 1, 0, 0, 0) != 0:
            return f"cannot enable child subreaper: {os.strerror(ctypes.get_errno())}"
    except (AttributeError, OSError) as error:
        return f"child subreaper unavailable: {error}"
    return None


def forward(child, sig):
    try:
        os.killpg(child.pid, sig)
    except ProcessLookupError:
        # Exited between polling and delivery. The waiter still owns its status.
        pass
    except PermissionError as error:
        print(f"Cannot forward signal {sig}, waiting for physical exit: {error}", file=sys.stderr)


def leader_exited(pid):
    # Observe without reaping. While the leader is waitable its PID cannot
    # be recycled, even after it has left the group. Reap adopted helpers
    # during the run so Bun can observe their exits.
    if hasattr(os, "waitid"):
        while True:
            event = os.waitid(os.P_ALL, 0, os.WEXITED | os.WNOHANG | os.WNOWAIT)
            if event and event.si_pid == pid:
                break
            if event and event.si_pid:
                os.waitpid(event.si_pid, 0)
            else:
                yield False
    else:
        # macOS Python builds without waitid. NOTE_EXIT leaves status intact.
        queue = select.kqueue()
        try:
            watch = select.kevent(pid, filter=select.KQ_FILTER_PROC,
                                  flags=select.KQ_EV_ADD | select.KQ_EV_ONESHOT,
                                  fflags=select.KQ_NOTE_EXIT)
            try:
                queue.control([watch], 0, 0)
            except ProcessLookupError:
                pass  # Already exited. Only this launcher can reap it.
            else:
                while not queue.control([], 1, 0):
                    yield False
        finally:
            queue.close()
    yield True


def helpers_possible(pid, adopted):
    # Fast path only. Never use this observation to authorize cleanup.
    if adopted:
        try:
            return Path("/proc/thread-self/children").read_text().split() != [str(pid)]
        except OSError:
            return True
    try:
        os.killpg(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        pass
    return True


def wait_for_tests(child, interrupts, adopted=False):
    # Keep the leader waitable throughout the final grace period. Signal
    # handlers only record intent. Never use the PGID after waitpid below.
    observations = leader_exited(child.pid)
    exited = escalated = False
    cancel_at = finish_at = None
    while True:
        if not exited and next(observations):
            exited = True
            finish_at = time.monotonic() + 2
        if interrupts and cancel_at is None:
            forward(child, interrupts[0])
            cancel_at = time.monotonic() + 2
        if cancel_at is not None and not escalated and time.monotonic() >= cancel_at:
            forward(child, signal.SIGKILL)
            escalated = True
        if exited:
            if escalated or not helpers_possible(child.pid, adopted):
                break
            if cancel_at is None and time.monotonic() >= finish_at:
                break
        time.sleep(0.02)
    _, status = os.waitpid(child.pid, 0)
    child.returncode = os.waitstatus_to_exitcode(status)
    return child.returncode


def retention_reason(cancelled=False):
    # Called only by the single-purpose subreaper after leader exit. Reap
    # exited orphans before deciding. The PGID has been released.
    # A cancelled group may still be exiting after SIGKILL. Ordinary
    # completion already used its grace period with the PGID reserved.
    deadline = time.monotonic() + (2 if cancelled else 0)
    while True:
        try:
            pid, _ = os.waitpid(-1, os.WNOHANG)
        except OSError as error:
            if error.errno == errno.ECHILD:
                return None
            return f"cannot confirm descendant exit: {error}"
        if pid == 0:
            if time.monotonic() >= deadline:
                return "test descendants may still be running"
            time.sleep(0.05)


def remove_owned(parent, name, owned):
    # Only traverse the pinned root. A renamed directory, replacement or
    # symlink at its old name must never redirect recursive deletion.
    identity = os.fstat(owned)
    if not os.path.samestat(identity, os.lstat(name, dir_fd=parent)):
        raise OSError("test directory replaced")
    os.fchdir(owned)
    for entry in os.listdir("."):
        if stat.S_ISDIR(os.lstat(entry).st_mode):
            shutil.rmtree(entry)
        else:
            os.unlink(entry)
    if os.path.samestat(identity, os.lstat(name, dir_fd=parent)):
        os.rmdir(name, dir_fd=parent)


def run(command, interrupts):
    if not hasattr(os, "waitid") and not hasattr(select, "kqueue"):
        raise RuntimeError("Test supervision requires waitid or kqueue")
    if not shutil.rmtree.avoids_symlink_attacks:
        raise RuntimeError("Test cleanup requires descriptor-based directory removal")
    base = Path(os.getenv("TMPDIR") or os.getenv("TMP") or os.getenv("TEMP") or "/tmp").resolve(strict=True)
    production = (Path.home() / ".ravi").resolve()
    if production == base or production in base.parents:
        raise RuntimeError("Refusing test temporary storage inside operator state")

    unavailable = adopt_descendants()
    if unavailable:
        # Do not create a disposable tree we cannot safely reclaim. Normal
        # fixture teardown still applies. Preserve the caller's own temp root.
        print(f"Preserving test state after interruption: {unavailable}. No recursive cleanup.", file=sys.stderr)
        child = subprocess.Popen(command, start_new_session=True)
        return wait_for_tests(child, interrupts)

    # Pin both directories across the run. Never accept a cleanup path from
    # the child, the environment, a previous run or a directory listing.
    flags = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY
    parent = os.open(base, flags)
    name = "rt-" + secrets.token_hex(6)
    os.mkdir(name, mode=0o700, dir_fd=parent)
    owned = os.open(name, flags, dir_fd=parent)
    root = str(base / name)
    child = None
    try:
        child = subprocess.Popen(command, start_new_session=True, env=dict(os.environ, TMPDIR=root, TMP=root, TEMP=root))
        return wait_for_tests(child, interrupts, adopted=True)
    finally:
        try:
            if child is not None and child.returncode is None:
                reason = "test leader may still be running"
            else:
                reason = retention_reason(cancelled=bool(interrupts))
            if reason:
                print(f"Preserving {root}: {reason}", file=sys.stderr)
            else:
                remove_owned(parent, name, owned)
        except (OSError, RecursionError) as error:
            print(f"Could not clean test directory {root}: {error}", file=sys.stderr)
        finally:
            os.close(owned)
            os.close(parent)


if __name__ == "__main__":
    command = sys.argv[1:]
    if command[:2] != ["bun", "test"] and command[:3] != ["bun", "--no-env-file", "test"]:
        sys.exit("Usage: python3 scripts/supervise-tests.py bun [--no-env-file] test ...")
    # An inherited SIG_IGN would let the kernel discard the real status.
    signal.signal(signal.SIGCHLD, signal.SIG_DFL)
    interrupts = []
    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP, signal.SIGQUIT):
        signal.signal(sig, lambda received, frame: interrupts.append(received))
    result = run(command, interrupts)
    if interrupts or result < 0:
        sig = interrupts[0] if interrupts else -result
        if sig not in (signal.SIGKILL, signal.SIGSTOP):
            signal.signal(sig, signal.SIG_DFL)
        os.kill(os.getpid(), sig)
        sys.exit(128 + sig)
    sys.exit(result)
