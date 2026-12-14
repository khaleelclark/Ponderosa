"""Fixed, unprivileged Browser desktop inside the system-managed seat."""
import base64
import json
import os
from pathlib import Path
import re
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
import zlib

WIDTH, HEIGHT = 1280, 800
KEYS = re.compile(r"(?:(?:ctrl|control|alt|shift|super)\+){0,3}(?:[a-z0-9]|return|enter|escape|tab|space|backspace|delete|insert|home|end|page_up|page_down|left|right|up|down|f(?:[1-9]|1[0-2]))", re.I | re.ASCII)


def reply(value):
    print(json.dumps(value, separators=(",", ":")), flush=True)


def xdotool(*arguments):
    return subprocess.check_output(
        ["/usr/bin/xdotool", *arguments], stdin=subprocess.DEVNULL, timeout=1,
    ).decode("utf8").strip()


def png_chunk(kind, data):
    content = kind + data
    return struct.pack(">I", len(data)) + content + struct.pack(">I", zlib.crc32(content))


def frame():
    with open("/tmp/Xvfb_screen0", "rb") as framebuffer:
        data = framebuffer.read(4 * 1024 * 1024)
    words = struct.unpack(">25I", data[:100])
    offset = words[0] + words[19] * 12
    if (words[1:6] != (7, 2, 24, WIDTH, HEIGHT) or words[7] not in (0, 1) or
        words[11:12] != (32,) or words[12] != WIDTH * 4 or
        words[14:17] != (0xFF0000, 0xFF00, 0xFF) or offset + WIDTH * HEIGHT * 4 > len(data)):
        raise ValueError("Unexpected Browser framebuffer")
    pixmap = memoryview(data)[offset:]
    stride = WIDTH * 3 + 1
    pixels = bytearray(stride * HEIGHT)
    channels = (2, 1, 0) if words[7] == 0 else (1, 2, 3)
    for y in range(HEIGHT):
        row = pixmap[y * WIDTH * 4:(y + 1) * WIDTH * 4]
        start = y * stride + 1
        for index, channel in enumerate(channels):
            pixels[start + index:start + stride - 1:3] = row[channel::4].tobytes()
    ihdr = struct.pack(">IIBBBBB", WIDTH, HEIGHT, 8, 2, 0, 0, 0)
    png = b"\x89PNG\r\n\x1a\n" + png_chunk(b"IHDR", ihdr) + png_chunk(b"IDAT", zlib.compress(pixels, 1)) + png_chunk(b"IEND", b"")
    return base64.b64encode(png).decode("ascii")


def input_event(item):
    if not isinstance(item, dict):
        raise ValueError("Invalid Browser input")
    kind = item.get("kind")
    if kind in ("click", "move") and set(item) == {"kind", "x", "y"}:
        x, y = item["x"], item["y"]
        if type(x) is not int or type(y) is not int or not (0 <= x < WIDTH and 0 <= y < HEIGHT):
            raise ValueError("Pointer outside Browser")
        xdotool("mousemove", str(x), str(y), *(["click", "1"] if kind == "click" else []))
    elif kind == "key" and set(item) == {"kind", "key"} and isinstance(item["key"], str) and KEYS.fullmatch(item["key"]):
        parts = item["key"].split("+")
        modifiers = [part.lower().replace("control", "ctrl") for part in parts[:-1]]
        if len(set(modifiers)) != len(modifiers):
            raise ValueError("Duplicate Browser modifier")
        key = "Return" if parts[-1].lower() == "enter" else parts[-1]
        xdotool("key", "--clearmodifiers", "+".join([*modifiers, key]))
    elif kind == "type" and set(item) == {"kind", "text"} and isinstance(item["text"], str):
        text = item["text"]
        if not text or len(text.encode("utf8")) > 1024 or re.search(r"[\x00-\x08\x0b-\x1f\x7f]", text):
            raise ValueError("Unsupported Browser text")
        for offset in range(0, len(text), 32):
            subprocess.run(
                ["/usr/bin/xdotool", "type", "--clearmodifiers", "--delay", "0", "--file", "-"],
                input=text[offset:offset + 32].encode("utf8"), check=True, timeout=1,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            )
    else:
        raise ValueError("Unsupported Browser input")


def copy_stream(source, target):
    try:
        while data := source.recv(65536):
            target.sendall(data)
    except OSError:
        pass
    finally:
        try:
            target.shutdown(socket.SHUT_WR)
        except OSError:
            pass


def bridge(front, capacity):
    with front, socket.socket(socket.AF_UNIX) as back:
        try:
            back.connect("/https.sock")
            outgoing = threading.Thread(target=copy_stream, args=(front, back), daemon=True)
            outgoing.start()
            copy_stream(back, front)
            outgoing.join(timeout=2)
        except OSError:
            pass
        finally:
            capacity.release()


def receive(listener):
    capacity = threading.BoundedSemaphore(24)
    while True:
        connection, _ = listener.accept()
        if capacity.acquire(blocking=False):
            threading.Thread(target=bridge, args=(connection, capacity), daemon=True).start()
        else:
            connection.close()


def main():
    broker_pid_ns = os.environ.pop("PONDEROSA_BROKER_PID_NS", "")
    if (not re.fullmatch(r"pid:\[[0-9]+\]", broker_pid_ns) or
        os.readlink("/proc/self/ns/pid") == broker_pid_ns or
        os.readlink("/proc/self") != str(os.getpid())):
        raise RuntimeError("Browser requires a private PID namespace and procfs")
    if os.getuid() == 0 or len(Path("/proc/net/route").read_text().splitlines()) != 1:
        raise RuntimeError("Browser requires a private network and ordinary UID")
    os.environ.update({"DISPLAY": ":1", "XAUTHORITY": "/tmp/authority", "PATH": "/usr/bin:/bin"})
    Path("/tmp/.X11-unix").mkdir(mode=0o700)
    subprocess.run(
        ["/usr/bin/xauth", "-f", "/tmp/authority", "add", ":1", ".", os.urandom(16).hex()],
        check=True, stdout=subprocess.DEVNULL, timeout=3,
    )
    with socket.create_server(("127.0.0.1", 0)) as listener:
        threading.Thread(target=receive, args=(listener,), daemon=True).start()
        display = subprocess.Popen(
            ["/usr/bin/Xvfb", ":1", "-screen", "0", "1280x800x24", "-nolisten", "tcp",
             "-fbdir", "/tmp", "-auth", "/tmp/authority"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
        )
        browser = None
        try:
            for _ in range(100):
                if Path("/tmp/.X11-unix/X1").exists():
                    break
                if display.poll() is not None:
                    raise RuntimeError("Private Browser display exited")
                time.sleep(0.03)
            browser = subprocess.Popen(
                ["/opt/google/chrome/chrome", "--ozone-platform=x11", "--window-size=1280,800",
                 "--class=ponderosa-computer-browser", "--no-first-run", "--no-default-browser-check",
                 "--disable-background-networking", "--disable-extensions", "--disable-quic",
                 "--user-data-dir=/profile", "--proxy-bypass-list=<-loopback>",
                 "--proxy-server=http://127.0.0.1:" + str(listener.getsockname()[1]), "about:blank"],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
            )
            for _ in range(150):
                if browser.poll() is not None:
                    raise RuntimeError("Stock Chromium exited during sandbox startup")
                try:
                    window = xdotool("search", "--onlyvisible", "--class", "^ponderosa-computer-browser$").splitlines()[-1]
                    xdotool("windowfocus", window)
                    break
                except (subprocess.SubprocessError, IndexError):
                    time.sleep(0.06)
            else:
                raise RuntimeError("Browser desktop is unavailable")
            reply({"ready": True})
            while browser.poll() is None:
                line = sys.stdin.buffer.readline(8193)
                if not line:
                    return
                if len(line) > 8192 or not line.endswith(b"\n"):
                    raise ValueError("Oversized seat message")
                request = json.loads(line)
                if request == {"op": "close"}:
                    browser.send_signal(signal.SIGTERM)
                    browser.wait(timeout=8)
                    reply({"closed": True})
                    return
                if request == {"op": "frame"}:
                    reply({"frame": frame()})
                else:
                    try:
                        input_event(request["input"])
                        reply({"ok": True})
                    except ValueError:
                        reply({"error": "Unsupported Browser input"})
        finally:
            if browser and browser.poll() is None:
                browser.terminate()
            display.terminate()
            display.wait(timeout=3)


if __name__ == "__main__":
    main()
