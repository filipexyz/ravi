"""Run one bun test in a disposable temporary directory (POSIX)."""
import os
import secrets
import shutil
import signal
import subprocess
import stat
import sys
import time
from pathlib import Path


def forward(child, sig):
    try:
        os.killpg(child.pid, sig)
    except ProcessLookupError:
        # Exited between poll and delivery. wait() still owns its status.
        pass


def wait_for_tests(child, interrupts):
    # The signal handler only records intent. Never race waitpid by signalling
    # a recycled process group from inside a handler.
    deadline = None
    while child.poll() is None:
        if deadline is None and interrupts:
            forward(child, interrupts[0])
            deadline = time.monotonic() + 2
        elif deadline is not None and time.monotonic() >= deadline:
            forward(child, signal.SIGKILL)
            return child.wait()
        try:
            return child.wait(timeout=0.1)
        except subprocess.TimeoutExpired:
            pass
    return child.returncode


def group_gone(pid):
    # The leader can die before a helper closes its files. Retain the
    # directory if the group is still present or its status is unknown.
    for _ in range(40):
        try:
            os.killpg(pid, 0)
        except ProcessLookupError:
            return True
        time.sleep(0.05)
    return False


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
    if not shutil.rmtree.avoids_symlink_attacks:
        raise RuntimeError("Test cleanup requires descriptor-based directory removal")
    base = Path(os.getenv("TMPDIR") or os.getenv("TMP") or os.getenv("TEMP") or "/tmp").resolve(strict=True)
    production = (Path.home() / ".ravi").resolve()
    if production == base or production in base.parents:
        raise RuntimeError("Refusing test temporary storage inside operator state")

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
        return wait_for_tests(child, interrupts)
    finally:
        try:
            if child is not None and (child.returncode is None or not group_gone(child.pid)):
                print(f"Test group still present, leaving {root}", file=sys.stderr)
            else:
                remove_owned(parent, name, owned)
        except OSError as error:
            print(f"Could not clean test directory {root}: {error}", file=sys.stderr)
        finally:
            os.close(owned)
            os.close(parent)


if __name__ == "__main__":
    command = sys.argv[1:]
    if command[:2] != ["bun", "test"] and command[:3] != ["bun", "--no-env-file", "test"]:
        sys.exit("Usage: python3 scripts/supervise-tests.py bun [--no-env-file] test ...")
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
