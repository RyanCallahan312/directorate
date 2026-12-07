"""Drive the pinned OpenCode command palette and settings dialogs in a private PTY."""

import base64
import errno
import fcntl
import json
import os
import pty
import re
import select
import signal
import struct
import subprocess
import sys
import termios
import time
import urllib.request


def setup_terminal():
    # Popen calls setsid before preexec_fn. Give the session its own controlling terminal.
    fcntl.ioctl(0, termios.TIOCSCTTY, 0)


def read_pty(fd):
    try:
        return os.read(fd, 65536)
    except OSError as error:
        if error.errno != errno.EIO:
            raise
        return b""


def close_child(child, fd):
    child.terminate()
    deadline = time.monotonic() + 1
    while child.poll() is None:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        if select.select([fd], [], [], min(0.05, remaining))[0] and not read_pty(fd):
            break
    try:
        child.wait(timeout=max(0, deadline - time.monotonic()))
    except subprocess.TimeoutExpired:
        child.kill()
        child.wait()


def exercise(fd):
    deadline = time.monotonic() + 15
    transcript = b""
    escape_sequence = re.compile(rb"\x1b\[[0-?]*[ -/]*[@-~]")

    def wait_for(text):
        nonlocal transcript
        while text not in escape_sequence.sub(b"", transcript):
            remaining = deadline - time.monotonic()
            if remaining <= 0 or not select.select([fd], [], [], remaining)[0]:
                raise RuntimeError(f"PTY never showed {text!r}: {transcript[-4000:]!r}")
            data = read_pty(fd)
            if not data:
                raise RuntimeError(f"OpenCode exited before showing {text!r}: {transcript[-4000:]!r}")
            transcript = (transcript + data)[-65536:]
        transcript = b""

    wait_for(b"ctrl+p commands")
    os.write(fd, b"\x10")
    wait_for(b"Search")
    os.write(fd, b"directorate")
    wait_for(b"Configure The Directorate")
    print("real host registered /directorate-configure", flush=True)
    os.write(fd, b"\r")
    wait_for(b"Global Charter")
    os.write(fd, b"\r")
    wait_for(b"Directorate Seats (panel models)")
    print("real host opened Global Charter settings", flush=True)


def exercise_server(fd, pid, directory, expected):
    deadline = time.monotonic() + 24
    listening = re.compile(rb"server listening on (http://127\.0\.0\.1:\d+)")
    transcript = b""
    while not (match := listening.search(transcript)):
        remaining = deadline - time.monotonic()
        if remaining <= 0 or not select.select([fd], [], [], remaining)[0]:
            raise RuntimeError(f"server did not start: {transcript[-4000:]!r}")
        data = read_pty(fd)
        if not data:
            raise RuntimeError(f"server exited at startup: {transcript[-4000:]!r}")
        transcript = (transcript + data)[-65536:]

    request = urllib.request.Request(
        match[1].decode() + "/api/command",
        headers={
            "Authorization": "Basic " + base64.b64encode(
                f"opencode:{os.environ['OPENCODE_PASSWORD']}".encode()
            ).decode(),
            "x-opencode-directory": directory,
        },
    )

    current = None
    while time.monotonic() < deadline:
        with urllib.request.urlopen(
            request, timeout=max(0.1, deadline - time.monotonic())
        ) as response:
            commands = json.load(response)["data"]
        current = next(
            (command["description"] for command in commands
             if command["name"] == "directorate-review"),
            None,
        )
        if current is not None:
            identity = re.fullmatch(
                re.escape(expected) + r" \[activation (\d+ [a-f0-9-]+)\]", current
            )
            if identity is None:
                break
            print(f"{pid} {identity[1]}")
            return
        time.sleep(0.05)
    raise RuntimeError(f"expected server command {expected!r}: got {current!r}")


def main():
    child = None
    interrupted = False

    def interrupt(_signal, _frame):
        nonlocal interrupted
        interrupted = True
        if child is not None:
            raise RuntimeError("PTY smoke interrupted")

    signal.signal(signal.SIGTERM, interrupt)
    signal.signal(signal.SIGINT, interrupt)
    executable = sys.argv[1]
    server = len(sys.argv) > 2
    args = ["serve", "--hostname", "127.0.0.1", "--port", "0"] if server else ["--standalone"]
    fd, terminal = pty.openpty()
    try:
        try:
            fcntl.ioctl(terminal, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))
            child = subprocess.Popen(
                [executable, *args], stdin=terminal, stdout=terminal, stderr=terminal,
                start_new_session=True, preexec_fn=setup_terminal,
            )
        finally:
            os.close(terminal)

        if interrupted:
            raise RuntimeError("PTY smoke interrupted")
        if server:
            exercise_server(fd, child.pid, os.getcwd(), *sys.argv[2:])
        else:
            exercise(fd)
    finally:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        signal.signal(signal.SIGINT, signal.SIG_IGN)
        try:
            if child is not None:
                close_child(child, fd)
        finally:
            os.close(fd)


if __name__ == "__main__":
    main()
