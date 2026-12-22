"""Exercise supervision without starting Ravi, SQLite or a broker."""
import errno
import io
import os
import runpy
import select
import signal
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch


SUPERVISOR = Path(__file__).with_name("supervise-tests.py").resolve()
STUB = r"""
import fcntl, os, signal, sys, time
from pathlib import Path
root = Path(os.environ["TMPDIR"])
outer = Path(os.environ["RAVI_STATE_DIR"])
def barrier():
    if sys.stdin.buffer.read(1) != b"x":
        sys.exit(2)
state = root / "fixture"
state.mkdir()
(state / "db").write_text("temporary")
(state / "link").symlink_to(outer)
(root / "alias").symlink_to(outer)
mode = sys.argv[2]
if mode == "ignore":
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
if mode == "replace":
    root.rename(root.with_suffix(".moved"))
    root.symlink_to(outer)
if mode == "deep":
    # Old descriptor-based rmtree implementations recurse once per level.
    directory = state
    for _ in range(160):
        directory /= "d"
        directory.mkdir()
if mode in ("persistent", "detached", "early", "late"):
    leader = os.getpid()
    reader, writer = os.pipe()
    if os.fork() == 0:
        os.close(reader)
        if mode == "detached":
            os.setsid()
        if mode in ("early", "late"):
            def received(sig, frame):
                print("TERM received:", (state / "db").read_text(), flush=True)
            signal.signal(signal.SIGTERM, received)
        else:
            signal.signal(signal.SIGTERM, signal.SIG_IGN)
        os.write(writer, b"1")
        os.close(writer)
        if mode in ("early", "late"):
            signal.alarm(20)
            if mode == "late":
                while os.getppid() == leader:
                    time.sleep(.01)
                print("leader exited", flush=True)
            while True:
                signal.pause()
        barrier()
        print("read after supervisor exit:", (state / "db").read_text(), flush=True)
        os._exit(0)
    os.close(writer)
    assert os.read(reader, 1) == b"1"
    os.close(reader)
if mode == "reap":
    read_end, write_end = os.pipe()
    middle = os.fork()
    if middle == 0:
        helper = os.fork()
        if helper == 0:
            os._exit(0)
        os.write(write_end, str(helper).encode())
        os._exit(0)
    os.close(write_end)
    helper = int(os.read(read_end, 32))
    os.close(read_end)
    os.waitpid(middle, 0)
    deadline = time.monotonic() + 5
    while True:
        try:
            os.kill(helper, 0)
        except ProcessLookupError:
            break
        if time.monotonic() >= deadline:
            sys.exit(4)
        time.sleep(.02)
if mode == "group":
    if os.fork() == 0:
        time.sleep(0.25)
        (outer / "observed").write_text((state / "db").read_text())
        os._exit(0)
print("child diagnostic", file=sys.stderr, flush=True)
print(root, os.getpid(), flush=True)
if mode in ("wait", "ignore", "early", "detached"):
    signal.pause()
if mode in ("owner", "contender"):
    barrier()
    with (outer / "shared.db.schema.lock").open("a") as lock:
        if mode == "contender":
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                print("blocked", flush=True)
            else:
                sys.exit(3)
        fcntl.flock(lock, fcntl.LOCK_EX)
        print("acquired", flush=True)
        barrier()
if mode == "killed":
    os.kill(os.getpid(), signal.SIGKILL)
sys.exit(17 if mode in ("error", "deep") else 0)
"""


class Supervision(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name).resolve()
        self.sentinel = self.base / "sentinel"
        self.sentinel.mkdir()
        (self.sentinel / "db").write_text("keep")
        stub = self.base / "bun"
        stub.write_text("#!/usr/bin/env python3\n" + STUB)
        stub.chmod(0o700)

    def line(self, proc):
        if not select.select([proc.stdout], [], [], 10)[0]:
            self.fail("timed out waiting for the synthetic helper")
        return proc.stdout.readline().strip()

    def start(self, mode, ignore_sigchld=None):
        parent = Path(tempfile.mkdtemp(dir=self.base))
        env = dict(os.environ, TMPDIR=str(parent), PATH=f"{self.base}:{os.environ['PATH']}",
                   RAVI_STATE_DIR=str(self.sentinel))
        argv = [sys.executable, SUPERVISOR, "bun", "test", mode]
        if ignore_sigchld == "entry":
            # Some systems reset ignored SIGCHLD on exec. Also exercise
            # the disposition at the actual entry to the supervisor.
            launcher = ("import runpy, signal, sys; sys.argv = sys.argv[1:]; "
                        "signal.signal(signal.SIGCHLD, signal.SIG_IGN); "
                        "runpy.run_path(sys.argv[0], run_name='__main__')")
            argv = [sys.executable, "-c", launcher, *argv[1:]]
        elif ignore_sigchld == "exec":
            launcher = ("import os, signal, sys; signal.signal(signal.SIGCHLD, signal.SIG_IGN); "
                        "os.execv(sys.executable, sys.argv[1:])")
            argv = [sys.executable, "-c", launcher, *argv]
        proc = subprocess.Popen(argv, env=env,
                                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, bufsize=0)
        self.addCleanup(self.finish, proc)
        root, pid = self.line(proc).rsplit(" ", 1)
        self.assertEqual(Path(root).parent if sys.platform == "linux" else Path(root), parent)
        return proc, Path(root), int(pid)

    def finish(self, proc):
        if proc.poll() is None:
            proc.terminate()
        proc.communicate(timeout=15)

    def check(self, proc, root, status):
        _, stderr = proc.communicate(timeout=15)
        self.assertEqual(proc.returncode, status, stderr)
        self.assertIn("child diagnostic", stderr)
        if sys.platform == "linux":
            self.assertFalse(os.path.lexists(root), stderr)
        else:
            self.assertIn("no child subreaper", stderr)
            self.assertEqual((root / "fixture/db").read_text(), "temporary")
        self.assertEqual((self.sentinel / "db").read_text(), "keep")

    def test_normal_error_and_concurrent_kill(self):
        other, active, pid = self.start("wait")
        for mode, status in [("ok", 0), ("error", 17)]:
            proc, root, _ = self.start(mode)
            self.check(proc, root, status)
            self.assertEqual((active / "fixture/db").read_text(), "temporary")
        os.kill(pid, signal.SIGKILL)
        self.check(other, active, -signal.SIGKILL)

    def test_ignored_sigchld_does_not_discard_real_status(self):
        for stage in ("exec", "entry"):
            for mode, status in [("error", 17), ("killed", -signal.SIGKILL)]:
                with self.subTest(stage=stage, mode=mode):
                    proc, root, _ = self.start(mode, ignore_sigchld=stage)
                    self.check(proc, root, status)

    def test_deep_tree_keeps_error_status(self):
        proc, root, _ = self.start("deep")
        self.check(proc, root, 17)

    def test_cleanup_recursion_error_preserves_failure_and_diagnostic(self):
        # No child is started here. Inject the old recursive rmtree failure
        # even on Python releases with iterative removal.
        run = runpy.run_path(str(SUPERVISOR))["run"]
        stderr = io.StringIO()
        with patch.dict(os.environ, TMPDIR=str(self.base)), patch("sys.stderr", stderr), \
                patch("subprocess.Popen", return_value=Mock(returncode=17)), \
                patch.dict(run.__globals__, adopt_descendants=lambda: None,
                           wait_for_tests=Mock(return_value=17), retention_reason=Mock(return_value=None),
                           remove_owned=Mock(side_effect=RecursionError("tree too deep"))):
            self.assertEqual(run(["bun", "test"], []), 17)
        self.assertIn("Could not clean test directory", stderr.getvalue())
        self.assertIn("tree too deep", stderr.getvalue())

    def test_interrupt_and_timeout_escalation(self):
        for mode, sig in [("wait", signal.SIGINT), ("ignore", signal.SIGTERM)]:
            proc, root, _ = self.start(mode)
            if mode == "ignore":
                with self.assertRaises(subprocess.TimeoutExpired):
                    proc.wait(timeout=0.1)
            proc.send_signal(sig)
            self.check(proc, root, -sig)

    def test_descendant_finishes_before_cleanup(self):
        proc, root, _ = self.start("group")
        self.check(proc, root, 0)
        self.assertEqual((self.sentinel / "observed").read_text(), "temporary")

    def test_orphan_reaped_while_original_leader_waits(self):
        proc, root, _ = self.start("reap")
        self.check(proc, root, 0)

    def test_cancel_group_before_and_after_leader_exits(self):
        for mode in ("early", "late"):
            with self.subTest(mode=mode):
                proc, root, _ = self.start(mode)
                if mode == "late":
                    self.assertEqual(self.line(proc), "leader exited")
                proc.send_signal(signal.SIGTERM)
                self.assertEqual(self.line(proc), "TERM received: temporary")
                # The helper refuses TERM, holds the streams and has no exit
                # path before its 20 s watchdog except group escalation.
                self.check(proc, root, -signal.SIGTERM)

    def test_signal_during_final_wait_precedes_reaping(self):
        wait = runpy.run_path(str(SUPERVISOR))["wait_for_tests"]
        interrupts = []
        events = []
        now = [0]

        def advance(_):
            if not interrupts:
                interrupts.append(signal.SIGTERM)
            now[0] += 1

        def collect(pid, options):
            events.append(("reap", pid, now[0]))
            return pid, 17 << 8

        def deliver(group, sig):
            events.append((sig, group, now[0]))

        with patch.dict(wait.__globals__, leader_exited=lambda pid: iter([True]),
                        helpers_possible=lambda pid, adopted: True), \
                patch("time.sleep", advance), patch("time.monotonic", lambda: now[0]), \
                patch("os.killpg", deliver), patch("os.waitpid", collect):
            self.assertEqual(wait(Mock(pid=123), interrupts), 17)
        self.assertEqual(events, [(signal.SIGTERM, 123, 1), (signal.SIGKILL, 123, 3), ("reap", 123, 3)])

    def test_live_helper_keeps_state_even_after_leader_exit(self):
        for mode in ("persistent", "detached"):
            with self.subTest(mode=mode):
                proc, root, _ = self.start(mode)
                if mode == "detached":
                    proc.send_signal(signal.SIGTERM)
                # A pipe barrier keeps the helper alive until AFTER the decision.
                self.assertEqual(proc.wait(timeout=10), -signal.SIGTERM if mode == "detached" else 0)
                stdout, stderr = proc.communicate("x", timeout=10)
                self.assertIn("read after supervisor exit: temporary", stdout, stderr)
                self.assertIn("Preserving", stderr)
                self.assertIn("descendants" if sys.platform == "linux" else "subreaper", stderr)
                self.assertEqual((root / "fixture/db").read_text(), "temporary")

    def test_only_no_children_confirms_exit(self):
        reason = runpy.run_path(str(SUPERVISOR))["retention_reason"]
        with patch("os.waitpid", side_effect=PermissionError(errno.EPERM, "probe denied")):
            self.assertIn("probe denied", reason())
        with patch("os.waitpid", side_effect=[(123, 0), ChildProcessError(errno.ECHILD, "empty")]):
            self.assertIsNone(reason())

    def test_shared_lock_across_two_temporary_roots(self):
        first, a, _ = self.start("owner")
        first.stdin.write("x")
        first.stdin.flush()
        self.assertEqual(self.line(first), "acquired")
        second, b, _ = self.start("contender")
        self.assertNotEqual(a, b)
        second.stdin.write("x")
        second.stdin.flush()
        self.assertEqual(self.line(second), "blocked")
        first.stdin.write("x")
        first.stdin.flush()
        self.check(first, a, 0)
        self.assertEqual(self.line(second), "acquired")
        self.assertEqual((b / "fixture/db").read_text(), "temporary")
        second.stdin.write("x")
        second.stdin.flush()
        self.check(second, b, 0)

    def test_reject_operator_state_even_through_alias(self):
        state = self.base / ".ravi"
        state.mkdir()
        alias = self.base / "alias"
        alias.symlink_to(state)
        env = dict(os.environ, HOME=str(self.base), TMPDIR=str(alias), PATH=str(self.base))
        proc = subprocess.run([sys.executable, SUPERVISOR, "bun", "test", "ok"],
                              env=env, capture_output=True, text=True, timeout=5)
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("Refusing test temporary storage", proc.stderr)
        self.assertEqual(list(state.iterdir()), [])

    def test_replaced_root_is_left_alone(self):
        proc, root, _ = self.start("replace")
        _, stderr = proc.communicate(timeout=15)
        self.assertEqual(proc.returncode, 0)
        self.assertIn("directory replaced" if sys.platform == "linux" else "subreaper", stderr)
        self.assertTrue(root.is_symlink())
        self.assertEqual((self.sentinel / "db").read_text(), "keep")


if __name__ == "__main__":
    unittest.main()
