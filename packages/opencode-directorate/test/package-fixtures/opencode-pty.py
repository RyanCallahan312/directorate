"""Qualify the installed plugin with a dedicated OpenCode server and attached TUI."""

import base64
import codecs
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
import unicodedata
import urllib.parse
import urllib.request
from contextlib import contextmanager

ROWS, COLUMNS = 44, 132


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
            fcntl.ioctl(terminal, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLUMNS, 0, 0))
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


class Screen:
    """The cells on display. The TUI repaints only changed cells, so its output is not its text."""

    token = re.compile(
        r"\x1b\[(?P<args>[0-?]*)[ -/]*(?P<final>[@-~])"
        r"|\x1b[\]P_^X].*?(?:\x07|\x1b\\)"
        r"|\x1b[ -/]*[0-OQ-WYZ\\`-~]"
        r"|(?P<char>[^\x1b])",
        re.DOTALL,
    )

    def __init__(self, rows, columns):
        self.rows = rows
        self.columns = columns
        self.decoder = codecs.getincrementaldecoder("utf-8")("replace")
        self.pending = ""
        self.row = self.column = 0
        self.cells = [[" "] * columns for _ in range(rows)]

    def feed(self, data):
        self.pending += self.decoder.decode(data)
        position = 0
        while match := self.token.match(self.pending, position):
            position = match.end()
            if match["char"]:
                self.put(match["char"])
            elif match["final"]:
                self.control(match["args"], match["final"])
        # Keep a sequence split across reads until its remainder arrives.
        self.pending = self.pending[position:]

    def put(self, char):
        if char == "\r":
            self.column = 0
        elif char == "\n":
            self.newline()
        elif char == "\b":
            self.column = max(0, self.column - 1)
        elif char >= " " and not unicodedata.combining(char):
            if self.column >= self.columns:
                self.column = 0
                self.newline()
            self.cells[self.row][self.column] = char
            self.column += 1
            if unicodedata.east_asian_width(char) in "WF" and self.column < self.columns:
                self.cells[self.row][self.column] = ""
                self.column += 1

    def newline(self):
        if self.row + 1 < self.rows:
            self.row += 1
        else:
            self.cells = [*self.cells[1:], [" "] * self.columns]

    def control(self, args, final):
        if args[:1] in ("?", ">", "<", "="):
            if args == "?1049":
                self.erase(0, self.rows * self.columns)
            return
        numbers = [int(value) if value.isdigit() else 0 for value in args.split(";")]
        count = max(1, numbers[0])
        cursor = self.row * self.columns + min(self.column, self.columns - 1)
        if final in "Hf":
            self.row = min(count, self.rows) - 1
            self.column = min(max(1, numbers[1] if len(numbers) > 1 else 1), self.columns) - 1
        elif final == "G":
            self.column = min(count, self.columns) - 1
        elif final == "d":
            self.row = min(count, self.rows) - 1
        elif final == "A":
            self.row = max(0, self.row - count)
        elif final == "B":
            self.row = min(self.rows - 1, self.row + count)
        elif final == "C":
            self.column = min(self.columns - 1, self.column + count)
        elif final == "D":
            self.column = max(0, self.column - count)
        elif final == "X":
            self.erase(cursor, min(cursor + count, (self.row + 1) * self.columns))
        elif final in "JK":
            line = self.row * self.columns
            first, last = (0, self.rows * self.columns) if final == "J" else (line, line + self.columns)
            self.erase(first if numbers[0] else cursor, cursor + 1 if numbers[0] == 1 else last)

    def erase(self, first, last):
        for cell in range(first, last):
            self.cells[cell // self.columns][cell % self.columns] = " "

    def text(self):
        return "\n".join("".join(row).rstrip() for row in self.cells)


class Terminal:
    def __init__(self, fd, deadline):
        self.fd = fd
        self.deadline = deadline
        self.screen = Screen(ROWS, COLUMNS)

    def wait_for(self, pattern):
        while True:
            text = self.screen.text()
            match = re.search(pattern, text)
            if match:
                return match
            remaining = self.deadline - time.monotonic()
            if remaining <= 0 or not select.select([self.fd], [], [], remaining)[0]:
                raise RuntimeError(f"PTY never showed {pattern!r}:\n{text}")
            data = read_pty(self.fd)
            if not data:
                raise RuntimeError(f"PTY closed before showing {pattern!r}:\n{text}")
            self.screen.feed(data)

    def send(self, keys):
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
    # "┃" marks the focused row, so Enter acts on the row each wait names.
    terminal.wait_for(r"ctrl\+p commands")
    terminal.send(b"\x10")
    terminal.wait_for(r"Search commands")
    terminal.send(b"directorate")
    terminal.wait_for(r"┃ +Configure The Directorate")
    terminal.send(b"\r")
    terminal.wait_for(r"┃ +Global Charter")
    terminal.send(b"\r")
    terminal.wait_for(r"┃ +Default profile")
    terminal.send(b"Default review scope")
    terminal.wait_for(r"┃ +Default review scope")
    terminal.send(b"\r")
    terminal.wait_for(r"┃ +▪ branch branch commits beyond")
    terminal.send(b"repository")
    terminal.wait_for(r"┃ +repository whole repository, including")
    terminal.send(b"\r")
    terminal.wait_for(r"\(unsaved\)")
    terminal.send(b"save")
    terminal.wait_for(r"┃ +Save /")
    terminal.send(b"\r")
    terminal.wait_for(r"<Filed/Saved>")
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
    terminal.wait_for(r"Search commands")
    terminal.send(b"exit the app")
    terminal.wait_for(r"┃ +Exit the app")
    terminal.send(b"\r")


def run(executable, package):
    deadline = time.monotonic() + 50
    listening = r"server listening on (http://127\.0\.0\.1:\d+)"
    with open_terminal(executable, "serve", "--hostname", "127.0.0.1", "--port", "0") as (server, server_fd):
        url = Terminal(server_fd, deadline).wait_for(listening)[1]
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
