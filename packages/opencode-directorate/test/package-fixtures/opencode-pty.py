"""Qualify the installed plugin with a dedicated OpenCode server and attached TUI."""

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
import urllib.parse
import urllib.request
from contextlib import contextmanager


def setup_terminal():
    # Popen calls setsid before preexec_fn. Attach this session to its own PTY.
    fcntl.ioctl(0, termios.TIOCSCTTY, 0)
    signal.pthread_sigmask(signal.SIG_UNBLOCK, {signal.SIGINT, signal.SIGTERM})


def read_pty(fd):
    try:
        return os.read(fd, 65536)
    except OSError as error:
        if error.errno != errno.EIO:
            raise
        return b""


def wait_child(child, fd, deadline):
    while child.poll() is None:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            break
        if select.select([fd], [], [], min(remaining, 0.1))[0] and not read_pty(fd):
            break
    return child.wait(timeout=max(0, deadline - time.monotonic()))


def close_child(child, fd):
    if child.poll() is not None:
        return
    child.terminate()
    try:
        wait_child(child, fd, time.monotonic() + 6)
    except subprocess.TimeoutExpired as error:
        child.kill()
        child.wait(timeout=4)
        raise RuntimeError("OpenCode required forced shutdown") from error


@contextmanager
def open_terminal(executable, *arguments):
    fd, terminal = pty.openpty()
    child = None
    # Defer interruption until Popen has returned its owned child handle.
    previous = signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGINT, signal.SIGTERM})
    try:
        try:
            fcntl.ioctl(terminal, termios.TIOCSWINSZ, struct.pack("HHHH", 44, 132, 0, 0))
            child = subprocess.Popen(
                [executable, *arguments], stdin=terminal, stdout=terminal, stderr=terminal,
                start_new_session=True, preexec_fn=setup_terminal,
            )
        finally:
            os.close(terminal)
            signal.pthread_sigmask(signal.SIG_SETMASK, previous)
        yield child, fd
    finally:
        # Don't let a second signal interrupt teardown.
        previous = signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGINT, signal.SIGTERM})
        try:
            if child is not None:
                close_child(child, fd)
        finally:
            os.close(fd)
            signal.pthread_sigmask(signal.SIG_SETMASK, previous)


class Terminal:
    escape_sequence = re.compile(rb"\x1b\[[0-?]*[ -/]*[@-~]")

    def __init__(self, fd, deadline):
        self.fd = fd
        self.deadline = deadline
        self.transcript = b""

    def wait_for(self, expected):
        pattern = re.compile(re.escape(expected)) if isinstance(expected, bytes) else expected
        while True:
            plain = self.escape_sequence.sub(b"", self.transcript)
            match = pattern.search(plain)
            if match:
                self.transcript = plain[match.end():]
                return match
            remaining = self.deadline - time.monotonic()
            if remaining <= 0 or not select.select([self.fd], [], [], remaining)[0]:
                raise RuntimeError(f"PTY never showed {pattern.pattern!r}: {self.transcript[-5000:]!r}")
            data = read_pty(self.fd)
            if not data:
                raise RuntimeError(f"PTY closed before showing {pattern.pattern!r}: {self.transcript[-5000:]!r}")
            self.transcript = (self.transcript + data)[-65536:]

    def send(self, keys):
        self.transcript = b""
        os.write(self.fd, keys)


def request_server(url, deadline, route, payload=None):
    auth = base64.b64encode(f"opencode:{os.environ['OPENCODE_PASSWORD']}".encode()).decode()
    headers = {
        "Authorization": "Basic " + auth,
        "Content-Type": "application/json",
        "x-opencode-directory": urllib.parse.quote(os.getcwd(), safe=""),
    }
    request = urllib.request.Request(
        url + route, headers=headers, data=None if payload is None else json.dumps(payload).encode()
    )
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise RuntimeError(f"Deadline expired before {route}")
    with urllib.request.urlopen(request, timeout=remaining) as response:
        return json.load(response)


def discover(url, deadline):
    required = {
        "command": {"directorate-review", "directorate-export"},
        "agent": {"directorate_liaison", "directorate_auditor", "directorate_compliance", "directorate_seat"},
        "skill": {"directorate-lenses"},
    }
    for kind, names in required.items():
        data = request_server(url, deadline, f"/api/{kind}")["data"]
        missing = names - {item.get("name", item.get("id")) for item in data}
        if missing:
            raise RuntimeError(f"Missing installed {kind}: {sorted(missing)}")


def wait_for_plugin(url, deadline, package):
    plugins = []
    while time.monotonic() < deadline:
        plugins = request_server(url, deadline, "/api/plugin")["data"]
        for plugin in plugins:
            if plugin["source"].get("path") != package:
                continue
            if plugin["state"]["status"] == "failed":
                raise RuntimeError(f"OpenCode plugin activation failed: {plugin['state']}")
            if plugin["state"]["status"] == "active" and plugin.get("id") == "directorate":
                return
        time.sleep(0.05)
    raise RuntimeError(f"Installed Directorate plugin never became active: {plugins!r}")


def read_settings(url, deadline):
    return request_server(url, deadline, "/api/rpc/directorate/settings", {})["output"]["global"]


def exercise(terminal, url):
    if read_settings(url, terminal.deadline) != {}:
        raise RuntimeError("Expected a clean Global Charter before the TUI starts")
    terminal.wait_for(b"ctrl+p commands")
    terminal.send(b"\x10")
    terminal.wait_for(b"Search")
    terminal.send(b"directorate")
    terminal.wait_for(b"Configure The Directorate")
    terminal.send(b"\r")
    terminal.wait_for(b"Global Charter")
    terminal.send(b"\r")
    terminal.wait_for(b"Default profile")
    terminal.send(b"Default review scope")
    terminal.wait_for(b"Default review scope")
    terminal.send(b"\r")
    terminal.wait_for(b"branch commits beyond")
    terminal.send(b"repository")
    terminal.wait_for(b"whole repository, including")
    terminal.send(b"\r")
    terminal.wait_for(b"(unsaved)")
    terminal.send(b"save")
    terminal.wait_for(b"Save")
    terminal.send(b"\r")
    terminal.wait_for(b"<Filed/Saved>")
    saved = read_settings(url, terminal.deadline)
    profiles = saved["profiles"]
    if (saved["default_profile"] != "standard"
            or set(profiles) != {"iterate", "standard", "deep-audit"}
            or profiles["standard"]["default_scope"] != "repository"
            or profiles["iterate"]["default_scope"] != "branch"
            or profiles["deep-audit"]["default_scope"] != "branch"):
        raise RuntimeError("OpenCode server RPC did not read back the exact TUI edit")

    # The palette only opens again after the wizard releases its modal input.
    # Perform a second action and require the TUI to exit of its own accord.
    terminal.send(b"\x10")
    terminal.wait_for(b"Search")
    terminal.send(b"exit the app")
    terminal.wait_for(b"Exit the app")
    terminal.send(b"\r")


def run(executable, package):
    deadline = time.monotonic() + 50
    listening = re.compile(rb"server listening on (http://127\.0\.0\.1:\d+)")
    with open_terminal(executable, "serve", "--hostname", "127.0.0.1", "--port", "0") as (server, server_fd):
        url = Terminal(server_fd, deadline).wait_for(listening)[1].decode()
        wait_for_plugin(url, deadline, package)
        discover(url, deadline)
        with open_terminal(executable, "--server", url, os.getcwd()) as (tui, tui_fd):
            exercise(Terminal(tui_fd, deadline), url)
            exit_code = wait_child(tui, tui_fd, deadline)
            if exit_code != 0:
                raise RuntimeError(f"TUI exit action returned {exit_code}")
        if server.poll() is not None:
            raise RuntimeError(f"OpenCode server exited early: {server.returncode}")
    if server.returncode not in (0, 143):
        raise RuntimeError(f"OpenCode server did not shut down cleanly: {server.returncode}")
    print("installed command, agent and skill discovery; TUI save, RPC readback, exit action and teardown verified")


if __name__ == "__main__":
    def interrupt(_signal, _frame):
        raise RuntimeError("OpenCode smoke interrupted")

    signal.signal(signal.SIGTERM, interrupt)
    signal.signal(signal.SIGINT, interrupt)
    run(*sys.argv[1:])
