"""Exercise supervision without starting Ravi, SQLite or a broker."""
import os
import signal
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


SUPERVISOR = Path(__file__).with_name("supervise-tests.py").resolve()
STUB = r"""
import os, signal, sys, time
from pathlib import Path
root = Path(os.environ["TMPDIR"])
state = root / "fixture"
state.mkdir()
(state / "db").write_text("temporary")
(state / "link").symlink_to(root.parent / "sentinel")
(root / "alias").symlink_to(root.parent / "sentinel")
mode = sys.argv[2]
if mode == "ignore":
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
if mode == "replace":
    root.rename(root.with_suffix(".moved"))
    root.symlink_to(root.parent / "sentinel")
if mode == "group":
    if os.fork() == 0:
        time.sleep(0.25)
        (root.parent / "observed").write_text((state / "db").read_text())
        os._exit(0)
print(root, os.getpid(), flush=True)
print("child diagnostic", file=sys.stderr, flush=True)
if mode in ("wait", "ignore"):
    time.sleep(12)
sys.exit(17 if mode == "error" else 0)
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

    def start(self, mode):
        env = dict(os.environ, TMPDIR=str(self.base), PATH=f"{self.base}:{os.environ['PATH']}",
                   RAVI_STATE_DIR=str(self.sentinel))
        proc = subprocess.Popen([sys.executable, SUPERVISOR, "bun", "test", mode], env=env,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        self.addCleanup(self.finish, proc)
        root, pid = proc.stdout.readline().strip().rsplit(" ", 1)
        self.assertEqual(Path(root).parent, self.base)
        return proc, Path(root), int(pid)

    def finish(self, proc):
        if proc.poll() is None:
            proc.terminate()
        proc.communicate(timeout=6)

    def check(self, proc, root, status):
        _, stderr = proc.communicate(timeout=6)
        self.assertEqual(proc.returncode, status, stderr)
        self.assertIn("child diagnostic", stderr)
        self.assertFalse(os.path.lexists(root), stderr)
        self.assertEqual((self.sentinel / "db").read_text(), "keep")

    def test_normal_error_and_concurrent_kill(self):
        other, active, pid = self.start("wait")
        for mode, status in [("ok", 0), ("error", 17)]:
            proc, root, _ = self.start(mode)
            self.check(proc, root, status)
            self.assertEqual((active / "fixture/db").read_text(), "temporary")
        os.kill(pid, signal.SIGKILL)
        self.check(other, active, -signal.SIGKILL)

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
        self.assertEqual((self.base / "observed").read_text(), "temporary")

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
        _, stderr = proc.communicate(timeout=6)
        self.assertEqual(proc.returncode, 0)
        self.assertIn("directory replaced", stderr)
        self.assertTrue(root.is_symlink())
        self.assertEqual((self.sentinel / "db").read_text(), "keep")


if __name__ == "__main__":
    unittest.main()
