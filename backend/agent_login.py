"""Signing in from the Assistant's card: a button that starts the vendor's own command.

`claude auth login`, `codex login` and `agy` are what the card tells people to
type in a terminal. The card's button starts the same command on this
computer. The command opens the vendor's page in the browser, the person signs
in there, and the command stores the result wherever it always does.

WHAT STAYS TRUE (see ASSISTANT.md): PointillViz never asks for, receives or
stores a password, an API key or an OAuth token.

  * Nothing is ever written to the command's input, so an authorization code
    cannot pass through this app. A sign-in that ends in "paste this code"
    belongs in a terminal, which is what the card's fallback says.
  * The only thing kept from its output is the first https:// link, shown for
    when no browser opens. The rest is read so the command never blocks on a
    full pipe, and dropped: not stored, not logged, not sent to the page.
  * The command line comes from the provider (`login_argv`). Nothing in the
    request reaches it except a registered provider id.
  * Only a press of the button starts it. A probe never does: see
    agent_providers.probe().

WHAT THE PAGE IS TOLD: {state, url, signed_in}.

    state      idle | waiting | finished | failed | timed_out
    signed_in  True or False from the runtime's own read-only probe, or None
               when the runtime could not say (Antigravity's check asks its
               vendor's servers, and goes unanswered without a network)

REMOTE MACHINES. With the server on another computer, no browser opens where the
command runs, and the page's redirect to `localhost` usually lands on the wrong
computer. The link is still shown, and the card's terminal command is the way
through.
"""
from __future__ import annotations

import atexit
import os
import re
import signal
import subprocess
import sys
import threading
import time

from backend import agent_providers

#: A sign-in nobody finished is stopped after this long. It is a browser page
#: waiting for a person, so generous; it only has to stop a forgotten command
#: from holding its callback port for the rest of the server's life.
LOGIN_TIMEOUT_S = 600

#: How often a running sign-in asks the runtime whether somebody signed in some
#: other way, in a terminal for instance. Each answer runs a process. The usual
#: ending does not wait for this: the command exits, and that is asked about at once.
PROBE_EVERY_S = 5.0

IDLE = "idle"
WAITING = "waiting"
FINISHED = "finished"
FAILED = "failed"
TIMED_OUT = "timed_out"

_URL = re.compile(r"https://[^\s\"'<>\x1b\x07]+")
#: Colours, cursor moves and window titles, for the command that needs a
#: terminal. Stripped first, or an escape in the middle of a link would cut it.
_ESCAPES = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])")

#: Makes the terminal the command's own, then becomes the command: what a terminal
#: window does for a program. A program that opens /dev/tty needs it, and it is
#: what ends the command if this server dies without stopping it. A process of
#: its own rather than `preexec_fn`, which can deadlock in a server with threads.
_OWN_TERMINAL = ("import fcntl, os, sys, termios; fcntl.ioctl(0, termios.TIOCSCTTY, 0); "
                 "os.execv(sys.argv[1], sys.argv[1:])")

_LOCK = threading.Lock()
_RUNS: dict = {}


def _spawn(argv, env, terminal):
    """(process, fd to read its output from). Its input stays open and silent.

    Open rather than closed, because a command that reads a pasted code gives
    up at end-of-file. A new session, so stopping it takes the wrapper and the
    real binary together: `codex` is a launcher, and a survivor would keep the
    callback port. `terminal` is for a command that is an interactive program
    and needs a real one; Windows has no pty here, so there it runs without,
    and the card's fallback covers it if that is not enough.
    """
    common = {"cwd": os.path.expanduser("~"), "env": env}
    if os.name == "nt":
        common["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP
    else:
        common["start_new_session"] = True
    if terminal and os.name == "posix":
        import fcntl
        import pty
        import struct
        import termios
        master, slave = pty.openpty()
        # Wide, because a wrapped link is not a link.
        fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 50, 1000, 0, 0))
        try:
            proc = subprocess.Popen([sys.executable, "-I", "-c", _OWN_TERMINAL, *argv],
                                    stdin=slave, stdout=slave, stderr=slave, **common)
        except Exception:
            os.close(master)
            raise
        finally:
            os.close(slave)
        return proc, master
    proc = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT, bufsize=0, **common)
    return proc, proc.stdout.fileno()


class _Run:
    """One sign-in command, from its start until it ends or is stopped."""

    def __init__(self, provider_id, argv, env, terminal):
        self.provider_id = provider_id
        self.proc, self._fd = _spawn(argv, env, terminal)
        self._own_fd = bool(terminal and os.name == "posix")
        self.url = ""
        self.outcome = None
        self._signed_in = None
        self._asked_at = time.monotonic()
        self._asked_after_exit = False
        threading.Thread(target=self._read, daemon=True, name="pv-login-read").start()
        threading.Thread(target=self._watch, daemon=True, name="pv-login-watch").start()

    def _read(self):
        text = ""
        while True:
            try:
                chunk = os.read(self._fd, 4096)
            except OSError:         # a pty reports its other end closing this way
                break
            if not chunk:
                break
            if self.url:
                continue            # keep draining; the rest is not wanted
            text = (text + chunk.decode("utf-8", "replace"))[-16384:]
            clean = _ESCAPES.sub("", text)
            found = _URL.search(clean)
            # Only once something follows it: a link at the end of what has
            # arrived so far may be half a link.
            if found and found.end() < len(clean):
                self.url = found.group(0).rstrip(".,;)")
        if self._own_fd:
            try:
                os.close(self._fd)
            except OSError:
                pass

    def _watch(self):
        try:
            self.proc.wait(timeout=LOGIN_TIMEOUT_S)
        except subprocess.TimeoutExpired:
            self.outcome = self.outcome or TIMED_OUT
            self.stop()

    def stop(self):
        if self.proc.poll() is not None:
            return
        if os.name == "nt":
            subprocess.run(["taskkill", "/T", "/F", "/PID", str(self.proc.pid)],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            return
        # SIGKILL whether or not the launcher went on SIGTERM, for whatever of
        # the group is left. The group being gone already is the usual ending.
        for sig in (signal.SIGTERM, signal.SIGKILL):
            try:
                os.killpg(self.proc.pid, sig)
            except OSError:
                return
            try:
                self.proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                pass

    def _ask(self, exited):
        """The runtime's own answer: True, False, or None when it cannot say."""
        now = time.monotonic()
        if (exited and not self._asked_after_exit) or now - self._asked_at >= PROBE_EVERY_S:
            self._asked_at = now
            self._asked_after_exit = exited
            state = agent_providers.probe(self.provider_id, force=True)["state"]
            self._signed_in = {"ready": True, "logged_out": False}.get(state)
        return self._signed_in

    def snapshot(self):
        # In this order: an answer asked for before the command's exit was seen
        # could be the one from just before it finished signing in.
        code = self.proc.poll()
        signed_in = self._ask(code is not None)
        if signed_in and code is None:
            # Signed in some other way meanwhile, in a terminal for instance:
            # this command has nothing left to do.
            self.outcome = FINISHED
            self.stop()
            code = self.proc.poll()
        if code is None:
            state = WAITING
        else:
            state = self.outcome or (FINISHED if code == 0 else FAILED)
        return {"state": state, "url": self.url, "signed_in": signed_in}


def _env_for(runtime):
    """What the command runs with: the provider's choice, else this server's own,
    which is what the same command would get in the terminal that started it."""
    if hasattr(runtime, "login_env"):
        return runtime.login_env()
    return {k: v for k, v in os.environ.items() if not k.startswith("POINTILLVIZ_")}


def start(provider_id: str) -> dict:
    """Start the sign-in, or report the one already running. KeyError: no such provider."""
    spec = agent_providers.get(provider_id)
    runtime = spec.load()
    argv = runtime.login_argv()
    if not argv:
        return {"state": FAILED, "url": "", "signed_in": False}
    if agent_providers.probe(spec.id, force=True)["state"] == "ready":
        cancel(spec.id)         # a command left from before has nothing to do
        return {"state": IDLE, "url": "", "signed_in": True}
    with _LOCK:
        run = _RUNS.get(spec.id)
        if run is None or run.proc.poll() is not None:
            try:
                run = _Run(spec.id, argv, _env_for(runtime),
                           bool(getattr(runtime, "LOGIN_NEEDS_TERMINAL", False)))
            except OSError:
                return {"state": FAILED, "url": "", "signed_in": False}
            _RUNS[spec.id] = run
    return run.snapshot()


def state(provider_id: str) -> dict:
    """Where the sign-in stands. KeyError: no such provider."""
    spec = agent_providers.get(provider_id)
    with _LOCK:
        run = _RUNS.get(spec.id)
    if run is None:
        return {"state": IDLE, "url": "", "signed_in": None}
    return run.snapshot()


def cancel(provider_id: str) -> dict:
    """Stop the sign-in and forget it. KeyError: no such provider."""
    spec = agent_providers.get(provider_id)
    with _LOCK:
        run = _RUNS.pop(spec.id, None)
    if run is not None:
        run.outcome = run.outcome or FAILED
        run.stop()
    return {"state": IDLE, "url": "", "signed_in": None}


def _stop_all():
    with _LOCK:
        runs = list(_RUNS.values())
        _RUNS.clear()
    for run in runs:
        run.stop()


# Started in a session of its own, so Ctrl+C in the server's terminal never
# reaches it. Without this a closed server leaves a command waiting on its port.
atexit.register(_stop_all)
