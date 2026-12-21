"""Disposable socket test for the packaged Browser PID isolation preflight."""
import importlib.util
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
from types import SimpleNamespace
from unittest.mock import patch

package = Path(sys.argv.pop(1))
probe = importlib.util.spec_from_file_location("broker", package / "broker.py")
broker = importlib.util.module_from_spec(probe)
sys.dont_write_bytecode = True
probe.loader.exec_module(broker)


class PrivatePids(unittest.TestCase):
    def test_running_version(self):
        for version, supported in [("255.4-1ubuntu8.18", False), ("256", False),
                                   ("257", True), ("259.9-0ubuntu0.1", True), ("", False)]:
            with self.subTest(version=version), patch.object(broker.subprocess, "check_output", return_value=version) as show:
                self.assertEqual(broker.manager_supports_private_pids(), supported)
                show.assert_called_once_with(["/usr/bin/systemctl", "show", "--property=Version", "--value"],
                                             timeout=5, text=True, env={})
        with patch.object(broker.subprocess, "check_output", side_effect=subprocess.TimeoutExpired("systemctl", 5)):
            self.assertFalse(broker.manager_supports_private_pids())

    def test_noble_refuses_open_before_seat_allocation_and_allows_cleanup(self):
        profile = "a" * 32
        uid = os.getuid()
        with tempfile.TemporaryDirectory() as root, socket.socket(socket.AF_UNIX) as listener:
            root = Path(root)
            (root / "root").mkdir()
            endpoint = str(root / "broker.sock")
            listener.bind(endpoint)
            listener.listen()
            listener.settimeout(5)
            requests = iter([{"op": "open", "profileId": profile}, {"op": "idle", "profileId": profile}])
            accepted = iter(range(2))

            def accept():
                next(accepted)
                return listener.accept()

            replies = []

            def client():
                for request in requests:
                    with socket.socket(socket.AF_UNIX) as connection:
                        connection.settimeout(5)
                        connection.connect(endpoint)
                        with connection.makefile("rwb") as stream:
                            broker.send(stream, request)
                            replies.append(broker.json_line(stream, 8192))

            with (patch.object(broker, "configuration", return_value={"engineUid": uid, "profiles": [profile]}),
                  patch.object(broker, "PACKAGE", root), patch.object(broker.pwd, "getpwnam", return_value=SimpleNamespace(pw_uid=uid + 1)),
                  patch.object(broker, "trusted_parents"), patch.object(broker, "root_file"), patch.object(broker, "root_directory"),
                  patch.object(broker, "stop_seat") as stop, patch.object(broker, "run_seat") as launch,
                  patch.object(broker.subprocess, "check_output", return_value="255.4-1ubuntu8.18")):
                thread = threading.Thread(target=client)
                thread.start()
                try:
                    with self.assertRaises(StopIteration):
                        broker.serve(SimpleNamespace(accept=accept))
                finally:
                    thread.join(timeout=6)
                self.assertEqual(replies, [{"error": "private_pids_unavailable"}, {"closed": True}])
                launch.assert_not_called()
                self.assertEqual(stop.call_count, 2)

    def test_worker_refuses_current_or_missing_pid_namespace(self):
        for env in [{}, {"PONDEROSA_BROKER_PID_NS": os.readlink("/proc/self/ns/pid")}]:
            proc = subprocess.run([sys.executable, "-I", str(package / "worker.py")], env=env,
                                  capture_output=True, text=True, timeout=5)
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("requires a private PID namespace and procfs", proc.stderr)
            self.assertEqual(proc.stdout, "")


if __name__ == "__main__":
    unittest.main()
