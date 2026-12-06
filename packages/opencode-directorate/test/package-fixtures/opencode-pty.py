"""Drive the pinned OpenCode command palette and settings dialogs in a private PTY."""

import errno
import fcntl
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


def terminate_group(pid, sig):
    try:
        os.killpg(pid, sig)
    except ProcessLookupError:
        pass


def reap_session(leader):
    # The v2.4.4 JS plugin host can create a second process group. It
    # inherits the PTY session even when its own resolver is stuck.
    terminate_group(leader, signal.SIGKILL)
    try:
        processes = subprocess.check_output(["ps", "-axo", "pid="], timeout=2)
        for field in processes.split():
            pid = int(field)
            try:
                if os.getsid(pid) == leader:
                    terminate_group(os.getpgid(pid), signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass
    finally:
        os.waitpid(leader, 0)


def interrupt(_signal, _frame):
    raise RuntimeError("PTY smoke interrupted")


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
            try:
                data = os.read(fd, 65536)
            except OSError as error:
                if error.errno != errno.EIO:
                    raise
                data = b""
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


def main():
    signal.signal(signal.SIGTERM, interrupt)
    executable = sys.argv[1]
    pid, fd = pty.fork()
    if pid == 0:
        fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", 40, 120, 0, 0))
        os.execv(executable, [executable, "--standalone"])

    try:
        exercise(fd)
    finally:
        try:
            reap_session(pid)
        finally:
            os.close(fd)


if __name__ == "__main__":
    main()
