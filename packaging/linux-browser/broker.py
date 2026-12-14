"""Socket-activated fixed Linux Browser seat supervisor."""
import json
import os
from pathlib import Path
import pwd
import re
import select
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import time

PACKAGE = Path("/usr/lib/ponderosa-linux-browser")
CONFIG = Path("/etc/ponderosa/linux-browser.json")
STATE = Path("/var/lib/ponderosa-linux-browser")
RUNTIME = Path("/run/ponderosa-linux-browser")
NODE = "/opt/ponderosa-engine/resources/Ponderosa/runtime/node"
SEAT = "ponderosa-linux-browser-seat.service"
BROKER = "ponderosa-linux-browser.service"
ACCOUNT = "ponderosa-browser"
CHROME = "/opt/google/chrome"
MAX_REPLY = 6 * 1024 * 1024
PROFILE = re.compile(r"[a-z0-9]{32,64}", re.ASCII)


def json_line(stream, limit):
    line = stream.readline(limit + 1)
    if not line or len(line) > limit or not line.endswith(b"\n"):
        raise ValueError("Incomplete or oversized message")
    return json.loads(line)


def send(stream, payload):
    stream.write(json.dumps(payload, separators=(",", ":")).encode("utf8") + b"\n")
    stream.flush()


def trusted_parents(filename):
    for parent in filename.parents:
        info = parent.lstat()
        if (info.st_uid != 0 or not stat.S_ISDIR(info.st_mode) or
            info.st_mode & 0o022 and not info.st_mode & stat.S_ISVTX):
            raise ValueError("Untrusted Browser path parent")


def root_file(filename):
    trusted_parents(filename)
    info = filename.lstat()
    if info.st_uid != 0 or info.st_mode & 0o022 or not stat.S_ISREG(info.st_mode):
        raise ValueError("Untrusted package or configuration file")


def root_directory(filename, mode=0o711):
    trusted_parents(filename)
    try:
        filename.mkdir(mode=mode)
        filename.chmod(mode)
    except FileExistsError:
        pass
    info = filename.lstat()
    if info.st_uid != 0 or info.st_mode & 0o022 or not stat.S_ISDIR(info.st_mode):
        raise ValueError("Untrusted Browser directory")


def configuration():
    root_file(CONFIG)
    with CONFIG.open("rb") as stream:
        raw = stream.read(32769)
    if len(raw) > 32768:
        raise ValueError("Browser configuration is oversized")
    config = json.loads(raw)
    if set(config) != {"engineUid", "profiles", "destinations", "blockedAddresses"}:
        raise ValueError("Unsupported Browser configuration")
    if type(config["engineUid"]) is not int or config["engineUid"] <= 0:
        raise ValueError("Engine must have a dedicated non-root identity")
    if not isinstance(config["profiles"], list) or not config["profiles"] or any(
        not isinstance(name, str) or not PROFILE.fullmatch(name) for name in config["profiles"]
    ):
        raise ValueError("Invalid Browser profile inventory")
    return config


def manager_supports_private_pids():
    try:
        version = subprocess.check_output(
            ["/usr/bin/systemctl", "show", "--property=Version", "--value"],
            timeout=5, text=True, env={},
        ).strip()
    except (OSError, subprocess.SubprocessError, UnicodeError):
        return False
    release = re.match(r"([0-9]{1,5})(?:[.~-]|$)", version)
    return release is not None and int(release[1]) >= 257


def stop_seat():
    group = Path("/sys/fs/cgroup/system.slice") / SEAT / "cgroup.events"
    def inactive():
        state = subprocess.check_output(
            ["/usr/bin/systemctl", "show", "--property=ActiveState", "--value", SEAT], timeout=5, text=True
        ).strip()
        try:
            populated = "populated 1" in group.read_text()
        except FileNotFoundError:
            populated = False
        return state in {"inactive", "failed"} and not populated
    if inactive():
        return
    subprocess.run(["/usr/bin/systemctl", "stop", SEAT], timeout=15, check=True)
    if not inactive():
        raise RuntimeError("Browser seat has not drained")


def read_worker(stream, timeout=8):
    data = bytearray()
    until = time.monotonic() + timeout
    while time.monotonic() < until:
        if not select.select([stream], [], [], max(0, until - time.monotonic()))[0]:
            break
        chunk = os.read(stream.fileno(), min(65536, MAX_REPLY + 1 - len(data)))
        if not chunk:
            break
        data.extend(chunk)
        if len(data) > MAX_REPLY:
            break
        if data.endswith(b"\n"):
            return json.loads(data)
    raise ValueError("Browser worker reply was incomplete")


def profile_directory(profile, account):
    directory = STATE / profile
    try:
        directory.mkdir(mode=0o700)
        os.chown(directory, account.pw_uid, account.pw_gid, follow_symlinks=False)
    except FileExistsError:
        pass
    info = directory.lstat()
    if info.st_uid != account.pw_uid or info.st_gid != account.pw_gid or info.st_mode & 0o077 or not stat.S_ISDIR(info.st_mode):
        raise ValueError("Browser profile custody changed")
    return directory


def run_seat(stream, profile, config, account):
    directory = profile_directory(profile, account)
    with tempfile.TemporaryDirectory(prefix="seat-", dir=RUNTIME) as seat_name:
        seat = Path(seat_name)
        seat.chmod(0o711)
        relay_dir = seat / "relay"
        relay_dir.mkdir(mode=0o700)
        os.chown(relay_dir, account.pw_uid, account.pw_gid)
        relay_socket = relay_dir / "https.sock"
        relay = subprocess.Popen(
            [NODE, str(PACKAGE / "relay.mjs"), str(relay_socket)],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            user=account.pw_uid, group=account.pw_gid, extra_groups=[], env={}, bufsize=0,
        )
        worker = None
        try:
            send(relay.stdin, {key: config[key] for key in ("destinations", "blockedAddresses")})
            if read_worker(relay.stdout) != {"ready": True}:
                raise ValueError("Browser relay did not start")
            args = [
                "/usr/bin/systemd-run", "--quiet", "--wait", "--pipe", "--collect", "--unit=" + SEAT,
                "-p", "Slice=system.slice", "-p", "User=" + str(account.pw_uid),
                "-p", "Group=" + str(account.pw_gid), "-p", "RootDirectory=" + str(PACKAGE / "root"),
                "-p", "PrivateNetwork=yes", "-p", "PrivateDevices=yes", "-p", "PrivatePIDs=yes",
                "-p", "MountAPIVFS=yes", "-p", "ReadOnlyPaths=/", "-p", "ReadWritePaths=/tmp /profile",
                "-p", "TemporaryFileSystem=/tmp:mode=1777", "-p", "WorkingDirectory=/profile",
                "-p", "RuntimeMaxSec=3600", "-p", "KillMode=control-group", "-p", "TimeoutStopSec=8",
                "-p", "UMask=0077", "-p", "TasksMax=256", "-p", "MemoryMax=2G",
                "-p", f"BindReadOnlyPaths=/usr {CHROME} /etc/ld.so.cache /etc/fonts "
                       f"{PACKAGE / 'worker.py'}:/worker.py {relay_socket}:/https.sock",
                "-p", f"BindPaths={directory}:/profile",
                "--setenv=HOME=/profile", "--setenv=LANG=C.UTF-8",
                f"--setenv=PONDEROSA_BROKER_PID_NS={os.readlink('/proc/self/ns/pid')}",
            ]
            if BROKER:
                args += ["-p", "BindsTo=" + BROKER, "-p", "After=" + BROKER]
            args += ["/usr/bin/python3", "-I", "/worker.py"]
            worker = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, env={}, bufsize=0)
            ready = read_worker(worker.stdout, 20)
            if ready != {"ready": True}:
                raise ValueError("Browser desktop did not start")
            send(stream, ready)
            while True:
                request = json_line(stream, 8192)
                if request == {"op": "close"}:
                    send(worker.stdin, request)
                    if read_worker(worker.stdout, 12) != {"closed": True}:
                        raise ValueError("Browser did not acknowledge shutdown")
                    worker.wait(timeout=12)
                    break
                if request != {"op": "frame"} and (not isinstance(request, dict) or
                    set(request) != {"op", "input"} or request["op"] != "input"):
                    raise ValueError("Unsupported Browser request")
                send(worker.stdin, request)
                reply = read_worker(worker.stdout)
                if not isinstance(reply, dict) or tuple(reply) not in {("frame",), ("ok",), ("error",)}:
                    raise ValueError("Unrecognized desktop result")
                send(stream, reply)
        finally:
            relay.stdin.close()
            if worker is not None:
                stop_seat()
                worker.wait(timeout=5)
            try:
                relay.wait(timeout=5)
            except subprocess.TimeoutExpired:
                relay.kill()
                relay.wait(timeout=5)
    send(stream, {"closed": True})


def serve(listener):
    config = configuration()
    account = pwd.getpwnam(ACCOUNT)
    if account.pw_uid in {0, config["engineUid"]}:
        raise ValueError("Browser process needs its own non-root identity")
    if not (PACKAGE / "root").is_dir():
        raise ValueError("Browser mount root has not been installed")
    trusted_parents(PACKAGE / "root" / "worker.py")
    for filename in (PACKAGE / "worker.py", PACKAGE / "relay.mjs", PACKAGE / "linux-browser-relay.mjs", Path(NODE), Path(CHROME) / "chrome"):
        root_file(filename)
    root_directory(STATE)
    root_directory(RUNTIME)
    stop_seat()
    while True:
        connection, _ = listener.accept()
        with connection:
            _, uid, _ = struct.unpack("3i", connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
            if uid != config["engineUid"]:
                continue
            connection.settimeout(5)
            with connection.makefile("rwb", buffering=65536) as stream:
                try:
                    request = json_line(stream, 8192)
                    if (not isinstance(request, dict) or set(request) != {"op", "profileId"} or
                        request["op"] not in ("open", "idle") or request["profileId"] not in config["profiles"]):
                        raise ValueError("Unprovisioned Browser seat")
                    if request["op"] == "idle":
                        stop_seat()
                        send(stream, {"closed": True})
                        continue
                    if not manager_supports_private_pids():
                        send(stream, {"error": "private_pids_unavailable"})
                        continue
                    connection.settimeout(300)
                    run_seat(stream, request["profileId"], config, account)
                except (ValueError, OSError, subprocess.SubprocessError) as error:
                    # A failed stop must fence the complete broker, not just this connection.
                    stop_seat()
                    print(f"Linux Browser seat refused: {type(error).__name__}: {error}", file=sys.stderr)
                    try:
                        send(stream, {"error": "Browser seat unavailable"})
                    except OSError:
                        pass


if __name__ == "__main__":
    if os.geteuid() != 0 or os.environ.get("LISTEN_FDS") != "1" or os.environ.get("LISTEN_PID") != str(os.getpid()):
        raise SystemExit("Start Linux Browser through its socket unit.")
    with socket.socket(fileno=3) as activation:
        serve(activation)
