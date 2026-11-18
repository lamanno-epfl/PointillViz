"""Antigravity CLI (`agy`) as an `AgentRuntime`.

Everything here is a fact about ONE documented interface — `agy` in print mode
with NDJSON in and NDJSON out:

    agy -p --input-format stream-json --output-format stream-json

Nothing here is a fact about PointillViz's turns. That is `agent.Session`, and
there goes on being exactly one of it.

## The translation

    init                                   -> conversation id, recorded
    step_update / agent_response           -> buffered, then ("text", …)
    step_update / tool        (ACTIVE)     -> ("tool", {"name", "detail"})
    result                                 -> ("done", {"error", …})

`publish_panel` is the one tool call NOT announced as a `tool` event, exactly
as on the Claude and Codex paths: it emits its own `panel` when it runs, and a
drawer line about it would describe the same act twice.

## What this provider does NOT have, and does not pretend to have

REASONING. The documented headless CLI does not deliver reasoning text — only
`thinking_tokens`, a count. This runtime therefore never emits a `thinking`
event. An empty "Thinking" line is not a smaller truth; it is a different and
false one.

AN APPROVAL HANDSHAKE, AND THIS RUNTIME NEVER CALLS THE SESSION'S GATE.

Print mode has no interactive prompt, and `control_request`/`control_response`
on stdin are refused by the CLI with exit code 2. There is therefore no
message on which a tool call could be paused, so `request_tool_use` is
ACCEPTED BY THE CONSTRUCTOR AND NEVER INVOKED. The approval bar is not
consulted on this provider.

What DOES enforce policy is the MCP boundary. `agent_mcp_stdio` calls
`agent_policy.decide` before dispatching any tool, on the far side of the
process boundary, and a verdict that is not ALLOW is REFUSED with the message
that server already carries — "an approval is required and this server has no
way to ask for one. Nothing was executed." So:

    ALLOW  runs, as on the other providers.
    ASK    is safely DENIED. It is not silently allowed, and it is not
           resolvable interactively — the user is told, and nothing runs.
    DENY   is refused.

That is a real reduction in capability against Claude and Codex, not a
different route to the same place, and ASSISTANT.md documents it as such.

A CANCEL MESSAGE. The protocol has none. `interrupt()` signals the process
GROUP and then escalates, which is why `connect()` starts the child with
`start_new_session=True`.

## What this provider DOES have: run_plugin and publish_panel

Reached over `_UdsLoopbackServer`, a session-scoped Unix-domain socket, not
the token-bearing HTTP loopback Claude and Codex use — `agy` has no
documented way to hand this process's MCP child an HTTP bearer at all, and a
token written into `.agents/mcp_config.json` would sit in a file the agent
can read. The socket path itself is not a secret; the caller connecting to
it is identity-checked (OS user, and the specific `agy` process this session
spawned) before a byte of its request is read, and the session's real
`publish_token` is supplied from THIS server's own memory afterward — never
sent by, or to, the far side. See `_UdsLoopbackServer`'s docstring for the
exact boundary and what it does and does not close.

## Evidence labels used in this file

Comments marked OFFICIAL cite the vendor's documentation, `--help` of the
installed binary, or its CHANGELOG. Comments marked UNVERIFIED mark a shape
this app has reasoned about but has never seen a real `agy` produce. This
provider has not been run end to end against a real `agy`, so nothing in this
file may be read as evidence that Antigravity works.
"""

from __future__ import annotations

import asyncio
import collections
import hashlib
import json
import os
import re
import shutil
import signal
import subprocess
import sys

from backend import agent_providers as providers
from backend.agent_providers.antigravity_peer import proc_instance, verify_peer

_HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(_HERE))

#: Where an isolated PointillViz-managed install is kept. Checked BEFORE
#: `PATH`, because a copy this app placed on purpose is a copy whose version is
#: known, and because the official installer's own target (`~/.local/bin`)
#: appends to shell profiles and purges aliases — steps this app declines to
#: take on a user's behalf. `POINTILLVIZ_AGY` overrides everything.
AGY_ENV = "POINTILLVIZ_AGY"
AGY_OPT_DIR = os.path.expanduser("~/.local/opt/pointillviz-antigravity")

#: Every environment name that reaches the `agy` process. AN ALLOWLIST, not
#: "inherit everything and strip the names this file happens to know about":
#: a blocklist is only ever as safe as the list of things it remembered to
#: name, and every OTHER secret a user's shell profile exports — a personal
#: API key for an unrelated tool, a cloud credential, a bearer token — would
#: walk straight through it. An allowlist is safe by construction: a name not
#: on it never reaches the child, whether or not this file has ever heard of
#: it.
#:
#: Chosen for what `agy` DOCUMENTABLY needs to run at all, nothing more:
#:   HOME                    the OS keyring lives here — the entire reason the
#:                           subscription auth path this integration is built
#:                           on works at all
#:   PATH                    `agy` is a coding agent: it shells out to git,
#:                           node, python and whatever else a workspace needs.
#:                           Narrowing this would not remove a risk so much as
#:                           move it — the agent already has a full shell (see
#:                           PROMPT_APPENDIX) — while breaking the product for
#:                           every ordinary tool it cannot then find
#:   TMPDIR, TMP, TEMP       scratch space; several tools fail outright with
#:                           none
#:   USER, LOGNAME           queried by some CLI helpers for display and file
#:                           locking
#:   SHELL                   what a spawned shell command actually runs under
#:   LANG, LC_ALL            encoding; the wrong locale corrupts printed
#:                           unicode rather than merely looking different
#:   TERM                    even headless output can probe this
#:   XDG_CONFIG_HOME, XDG_CACHE_HOME, XDG_DATA_HOME
#:                           a user who has customized these gets the SAME
#:                           customization `agy` would read directly if run in
#:                           their own terminal; none of the three carries a
#:                           secret
#:
#: EXCLUDED ON PURPOSE, even where not literally a credential:
#:   SSH_AUTH_SOCK           a path to an agent socket that CAN MINT
#:                           credentials on request. Passing it through would
#:                           let a model-driven shell command authenticate as
#:                           the user to any SSH host without this process
#:                           ever holding a key itself.
#:   everything else         any API key, cloud credential or bearer token a
#:                           user's shell profile exports for THEIR OWN tools
#:                           stays exactly where it was set.
AGY_ENV_ALLOWLIST = (
    "HOME", "PATH", "TMPDIR", "TMP", "TEMP", "USER", "LOGNAME", "SHELL",
    "LANG", "LC_ALL", "TERM",
    "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME",
)

#: Added to that list for the sign-in alone, when no model is running: what it
#: takes to reach the person's browser and keyring, and to notice it is on a
#: remote machine (`agy` then prints a link instead of opening a browser).
#: SSH_AUTH_SOCK stays out, for the reason given above.
AGY_LOGIN_ENV_EXTRA = (
    "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "DBUS_SESSION_BUS_ADDRESS",
    "XDG_RUNTIME_DIR", "BROWSER", "SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY",
)

PROBE_TIMEOUT_S = 10
CONNECT_TIMEOUT_S = 30

#: How long the stream waits for `result` after an interrupt before it gives
#: up and ends the generator anyway. The session would otherwise sit with
#: `running` true until its pump is cancelled from outside.
INTERRUPT_GRACE_S = 15

#: How long a closing child gets between SIGTERM and SIGKILL of its GROUP.
CLOSE_GRACE_S = 5

#: How much of the CLI's stderr is kept for diagnosis — same numbers as the
#: Codex adapter's `STDERR_LINES`/`STDERR_LINE_CHARS`, because it is the same
#: problem: a connection that fails with an auth, permission or MCP-startup
#: complaint would otherwise fail SILENTLY (stderr sent to DEVNULL) or DUMP
#: the vendor's raw text into whatever surfaces the failure. Neither is
#: acceptable — the first is undiagnosable, the second risks a path, an
#: account detail or a stray secret the CLI itself printed reaching the
#: notebook. A bounded ring buffer, read on its own task so a chatty process
#: can never block the protocol pipe, gives a developer something to inspect
#: through `diagnostics()` WITHOUT it ever becoming part of an emitted event —
#: see `stream()` and `agent.py`'s error path, neither of which reads it.
STDERR_LINES = 40
STDERR_LINE_CHARS = 400

#: One `step_update` line can carry a whole tool output. asyncio's StreamReader
#: defaults to 64 KiB per line and raises inside its reader task when a line is
#: longer — the transport dies with no usable error anywhere. Same lesson as
#: the Claude provider's MAX_BUFFER_SIZE and Codex's STDIO_LINE_LIMIT: a
#: ceiling on a buffer, not an allocation.
STDIO_LINE_LIMIT = 16 * 1024 * 1024

CLIENT_NAME = "pointillviz"
CLIENT_VERSION = "0.1.0"

MCP_SERVER_NAME = "pointillviz"

#: The agent PointillViz defines for itself, workspace-locally. OFFICIAL:
#: custom agents live at `<workspace>/.agents/agents/<name>/agent.md`, carry
#: YAML frontmatter, and their markdown body compiles into the system prompt.
#: UNVERIFIED: that agy 1.1.25 discovers a workspace-local agent at all, and
#: whether a folder must be "trusted" first.
AGENT_NAME = "pointillviz"

#: The tools, named exactly as `agent_tools.build_tools` registers them. An
#: explicit opt-in list rather than "whatever the registry holds", so a tool
#: added tomorrow does not arrive at a new provider by itself. Matches
#: `codex_app_server.ENABLED_TOOLS` exactly. A tool that only reads
#: `session.run_dir`, such as `get_view_context`, needs no channel back to
#: the server at all. `set_viewer_camera` reaches the SAME
#: `UDS_ALLOWED_ACTIONS` channel `run_plugin`/`publish_panel` already use (see
#: that constant) rather than needing one of its own — listing it here is
#: what puts it in agy's tool schema at all; the UDS channel is what lets it
#: actually run.
ENABLED_TOOLS = (
    "list_datasets",
    "describe_dataset",
    "describe_sections",
    "tissue_map",
    "get_view_context",
    "capture_view",
    "query_region",
    "neighbours_of",
    "compare_cells",
    "set_viewer_camera",
    "focus_on",
    "set_viewer_tab",
    "set_viewer_sections",
    "set_viewer_paint",
    "paint_values",
    "set_viewer_selection",
    "list_plugins",
    "list_analyses",
    "read_analysis",
    "run_plugin",
    "publish_panel",
)

#: The tool whose result IS the panel. Suppressed from the method drawer on all
#: three providers.
SUPPRESSED_TOOL = "publish_panel"

#: How `agent_policy` and `agent_mcp_stdio` spell a tool of ours. Kept here as
#: a literal rather than imported so this module stays importable with nothing
#: else loaded; `agent_mcp_stdio.QUALIFIED` is the same string.
QUALIFIED = "mcp__" + MCP_SERVER_NAME + "__{}"

#: The ONLY usage fields carried into a `done` event. OFFICIAL: these five are
#: what the headless docs show in `result.usage`. An allowlist rather than a
#: numeric passthrough, because this lands in events.jsonl and stays there for
#: as long as the notebook does — and because an undocumented sixth field is
#: exactly where an account-wide figure would arrive. Dropping it loses a
#: number; carrying it could put a subscription summary into a scientific
#: record.
USAGE_FIELDS = ("input_tokens", "output_tokens", "thinking_tokens",
                "cache_read_tokens", "total_tokens")

#: How much of a drawer line is kept. It is a label, not a channel.
DETAIL_CHARS = 400

#: `publish_panel` and `run_plugin` reach the server over a Unix-domain
#: socket instead of the token-bearing HTTP loopback Claude and Codex use —
#: see `_UdsLoopbackServer` below for why, and ASSISTANT.md for the
#: security boundary. Recorded in `describe()` so the record says which path
#: served a given session, not just that it worked.
LOOPBACK_NOTE = ("publish_panel and run_plugin reach the server over a "
                 "session-scoped Unix-domain socket, identity-checked per "
                 "call — no bearer token ever reaches agy or disk")


# ---------------------------------------------------------------------------
# Peer verification for the Unix-domain loopback lives in
# `antigravity_peer.py` — `proc_instance` and `verify_peer`, imported above,
# are the whole of what this file reaches for. That module carries the
# design rationale (the UID/ancestry boundary, what it does and does not
# close, the macOS `LOCAL_PEERPID` caveat); this file only USES
# it, on the two calls below (`connect`'s `proc_instance`,
# `_UdsLoopbackServer._handle`'s `verify_peer`).
# ---------------------------------------------------------------------------


def find_cli():
    """The `agy` binary, or None. Looks; runs nothing.

    Order: an explicit override, then this app's own isolated install (newest
    version directory), then `PATH`.
    """
    override = os.environ.get(AGY_ENV)
    if override:
        return override if _executable(override) else None
    if os.path.isdir(AGY_OPT_DIR):
        for name in sorted(os.listdir(AGY_OPT_DIR), reverse=True):
            candidate = os.path.join(AGY_OPT_DIR, name, "agy")
            if _executable(candidate):
                return candidate
    return shutil.which("agy")


def _executable(path):
    return os.path.isfile(path) and os.access(path, os.X_OK)


class AntigravityProtocolError(RuntimeError):
    """A malformed or impossible NDJSON conversation."""


#: What `redact_stderr_line` masks. A HEURISTIC, said plainly: `agy` is
#: closed-source and this app does not know everything it might print on a
#: bad day — an auth failure, a proxy error, an MCP handshake gone wrong could
#: each plausibly echo back a header, a URL query string or a value from its
#: own environment. The patterns below are common CREDENTIAL SHAPES, not a
#: parser of `agy`'s output, and a shape this list does not know about still
#: gets through — which is exactly why `diagnostics()` returns THIS, the
#: bounded and heuristically-scrubbed version, as the thing anything general
#: reaches for, while the raw line stays one deliberate, separately-named
#: method call away rather than the default.
_REDACT_PATTERNS = (
    # Authorization headers and bearer tokens, wherever they appear.
    (re.compile(r"(?i)\b(authorization\s*:\s*)\S.*"), r"\1[REDACTED]"),
    (re.compile(r"(?i)\bbearer\s+\S+"), "Bearer [REDACTED]"),
    # key=value / key: value pairs whose key NAME is the credential.
    (re.compile(r"(?i)\b(api[_-]?key|token|secret|password|passwd|credential|"
                r"auth)([\"']?\s*[:=]\s*[\"']?)[^\s\"'&]+"),
     r"\1\2[REDACTED]"),
    # Vendor-shaped keys, wherever they occur (not only after a `key=`).
    (re.compile(r"\bsk-[A-Za-z0-9_-]{10,}"), "[REDACTED]"),
    (re.compile(r"\bsk-ant-[A-Za-z0-9_-]{10,}"), "[REDACTED]"),
    (re.compile(r"\bgh[pousr]_[A-Za-z0-9]{10,}"), "[REDACTED]"),
    (re.compile(r"\bxox[baprs]-[A-Za-z0-9-]{10,}"), "[REDACTED]"),
    (re.compile(r"\bAKIA[0-9A-Z]{12,}"), "[REDACTED]"),
    (re.compile(r"\bAIza[0-9A-Za-z_-]{20,}"), "[REDACTED]"),
    # A credential embedded in a URL: scheme://user:pass@host.
    (re.compile(r"(://[^\s:/@]+):[^\s@]+@"), r"\1:[REDACTED]@"),
    # A long, high-entropy-LOOKING run — the catch-all for a shape none of
    # the above named. Deliberately conservative (24+ chars, no spaces) so it
    # does not eat ordinary prose or file paths.
    (re.compile(r"\b[A-Za-z0-9+/_-]{24,}={0,2}\b"), "[REDACTED]"),
)


def redact_stderr_line(line: str) -> str:
    """One stderr line, with anything credential-shaped masked out.

    See `_REDACT_PATTERNS`. Order matters: the narrow, high-confidence
    patterns (an explicit `Authorization:` header, a vendor-prefixed key) run
    BEFORE the generic high-entropy catch-all, so a masked span is not then
    partially re-matched by the broader pattern — `redact_stderr_line`
    processes patterns in sequence over the ALREADY-redacted string, and a
    `[REDACTED]` placeholder is short and mixed-case-plus-brackets, which the
    catch-all's own length and character-class requirements do not match.
    """
    out = line
    for pattern, replacement in _REDACT_PATTERNS:
        out = pattern.sub(replacement, out)
    return out


class NdjsonTransport:
    """One `agy` print-mode subprocess, as "write one object, read many".

    Kept apart from the runtime so the runtime can be driven by a synthetic
    conversation instead of a process.

    The child is started in ITS OWN PROCESS GROUP. That is not tidiness: the
    documented protocol has no cancel message, so stopping a turn means
    signalling, and signalling one pid leaves whatever it spawned behind. The
    vendor's own CHANGELOG records exactly that failure — a stopped subagent
    tree whose descendants "kept running and the CLI still reported them as
    killed".
    """

    def __init__(self, argv, cwd=None, env=None):
        self._argv = argv
        self._cwd = cwd
        self._env = env
        self._proc = None
        #: THE PROCESS GROUP, CAPTURED AT START AND KEPT.
        #:
        #: Not derived from the pid when it is needed. `os.getpgid(pid)` fails
        #: with ProcessLookupError once the direct child has been reaped — and
        #: that is EXACTLY the case this must survive: `agy` exits cleanly,
        #: something it spawned does not, and the group still has to be taken
        #: down. Reading the pgid at start, when the child certainly exists,
        #: makes cleanup independent of whether the parent is still alive.
        #: `start_new_session=True` guarantees pgid == pid, but it is read
        #: rather than assumed.
        self._pgid = None
        #: Lines that were not JSON. Counted, never parsed further, never put
        #: into an event: a line the protocol did not promise is a diagnostic,
        #: not content.
        self.bad_lines = 0
        #: The CLI's stderr, bounded — see `STDERR_LINES`. Drained on its own
        #: task, read ONLY through `stderr_tail()`/`diagnostics()`, and NEVER
        #: by `stream()`: this is a debugging surface for a developer holding
        #: the runtime object, not a source of notebook events.
        self._errs = collections.deque(maxlen=STDERR_LINES)
        self._err_reader = None

    @property
    def pid(self):
        return None if self._proc is None else self._proc.pid

    @property
    def pgid(self):
        return self._pgid

    async def start(self):
        self._proc = await asyncio.create_subprocess_exec(
            *self._argv, cwd=self._cwd, env=self._env, limit=STDIO_LINE_LIMIT,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            start_new_session=True)
        try:
            self._pgid = os.getpgid(self._proc.pid)
        except (ProcessLookupError, OSError):
            # It died between exec and here. The pid is still the group leader
            # id that `start_new_session` gave it, so cleanup can still aim.
            self._pgid = self._proc.pid
        self._err_reader = asyncio.ensure_future(self._read_stderr())

    async def _read_stderr(self):
        """Drain stderr into the ring buffer, on its own task.

        Draining matters even if `stderr_tail()` is never called: a pipe
        nobody empties fills, and a process blocked writing to a full stderr
        stops answering on stdout too — the protocol would simply stall with
        no error anywhere. Same reasoning as the Codex adapter's identical
        method.
        """
        if self._proc is None or self._proc.stderr is None:
            return
        while True:
            line = await self._proc.stderr.readline()
            if not line:
                return
            self._errs.append(line.decode("utf-8", "replace")
                              .rstrip()[:STDERR_LINE_CHARS])

    def stderr_tail(self):
        """The last few stderr lines, UNREDACTED, for a human who has decided
        they need the raw text.

        Nothing in this codebase calls this instead of `diagnostics()` —
        `diagnostics()` is the surface anything reaching for "what did the
        CLI say" should use, and it returns the REDACTED tail. This method
        exists only because redaction is necessarily heuristic (see
        `redact_stderr_line`) and a developer debugging a failure the
        heuristic mangled needs a way to see the original line, deliberately,
        one call at a time — not as the default anything can reach.
        """
        return list(self._errs)

    def redacted_stderr_tail(self):
        """`stderr_tail()`, with anything that looks like a credential
        replaced by a placeholder. THE DEFAULT SURFACE — see `diagnostics()`.
        """
        return [redact_stderr_line(l) for l in self._errs]

    async def send_obj(self, obj):
        """One NDJSON message to stdin.

        OFFICIAL, from `agy --help`: `--input-format stream-json` "reads one
        NDJSON message per line from stdin and runs a turn for each".
        """
        if self._proc is None or self._proc.stdin is None:
            raise ConnectionError("the agy process is not running")
        self._proc.stdin.write((json.dumps(obj) + "\n").encode())
        await self._proc.stdin.drain()

    async def messages(self):
        """Decoded stdout objects until the process ends.

        A line that is not JSON is COUNTED AND SKIPPED rather than raised on.
        One malformed line must not end a turn that is otherwise progressing —
        but it must not pass silently either, which is what `bad_lines` and
        `diagnostics()` are for.
        """
        while True:
            line = await self._proc.stdout.readline()
            if not line:
                return
            text = line.strip()
            if not text:
                continue
            try:
                msg = json.loads(text)
            except ValueError:
                # SYNTACTICALLY INVALID. The protocol promised NDJSON and did
                # not deliver it, so nothing downstream can be trusted to mean
                # what it says: this is a protocol failure, not a shrug. It is
                # raised, `is_fatal` classifies it, and the session drops the
                # runtime rather than continuing to interpret a stream it can
                # no longer parse. (A structurally VALID event this app does
                # not recognise is a different thing entirely, and is ignored
                # on purpose — see `stream`.)
                self.bad_lines += 1
                raise AntigravityProtocolError(
                    f"malformed NDJSON on stdout (line {self.bad_lines})")
            if not isinstance(msg, dict):
                self.bad_lines += 1
                raise AntigravityProtocolError(
                    "NDJSON line was valid JSON but not an object")
            yield msg

    def signal_group(self, sig):
        """Send `sig` to the whole process group. True if it landed.

        Aimed at the pgid captured at start, NOT at `os.getpgid(pid)` — see
        `_pgid`. The direct child may already be gone; the group may not be.
        """
        if self._pgid is None:
            return False
        try:
            os.killpg(self._pgid, sig)
            return True
        except (ProcessLookupError, PermissionError, OSError):
            return False

    def group_alive(self):
        """Is anything still in the group? Signal 0 asks without delivering."""
        if self._pgid is None:
            return False
        try:
            os.killpg(self._pgid, 0)
            return True
        except (ProcessLookupError, OSError):
            return False
        except PermissionError:
            # Something is there; it is simply not ours to signal.
            return True

    async def close(self):
        """Close stdin, then take the GROUP down — even if `agy` already left.

        OFFICIAL: the headless docs say the process exits when stdin closes.
        That is tried first and given a bounded wait. THEN the group is checked
        SEPARATELY: a clean exit of the direct child proves nothing about what
        it spawned, and the vendor's own CHANGELOG records descendants
        surviving a stop that reported success. So SIGTERM and SIGKILL go to
        the captured pgid regardless of the parent's fate.
        """
        try:
            await self._close_process()
        finally:
            # ALWAYS, on every exit from the block above: an err reader left
            # running past the process it reads from is a task leak, one per
            # turn that ever closed a runtime.
            if self._err_reader is not None:
                self._err_reader.cancel()

    async def _close_process(self):
        proc, self._proc = self._proc, None
        if proc is not None and proc.returncode is None:
            try:
                if proc.stdin is not None:
                    proc.stdin.close()
            except Exception:                                   # noqa: BLE001
                pass
            try:
                await asyncio.wait_for(proc.wait(), CLOSE_GRACE_S)
            except (asyncio.TimeoutError, Exception):           # noqa: BLE001
                pass
        # The parent's exit status is deliberately NOT a reason to stop here.
        for sig in (signal.SIGTERM, signal.SIGKILL):
            if not self.group_alive():
                return
            if not self.signal_group(sig):
                return
            deadline = asyncio.get_running_loop().time() + CLOSE_GRACE_S
            while asyncio.get_running_loop().time() < deadline:
                if not self.group_alive():
                    return
                await asyncio.sleep(0.05)

    def diagnostics(self):
        # REDACTED, not raw: an item behind this general-purpose accessor
        # must not be a raw credential leak waiting for the next caller who
        # reaches for it — see `redact_stderr_line`. Raw text is still
        # reachable, one deliberate call at a time, via `stderr_tail()`.
        return {"bad_lines": self.bad_lines,
               "stderr_tail": self.redacted_stderr_tail()}


#: The actions this channel carries, and NOTHING else — deliberately narrower
#: than the full MCP surface. Most tools work fine as a `DisconnectedPort` or
#: over this UDS port without a request/response round trip (they touch only
#: `run_dir`, which every process already has); only these need a channel
#: back to the server at all, so only these get one. `viewer_action` is the
#: channel `UdsLoopbackPort.apply_viewer_action` uses for the whole
#: viewer-control tool family (camera, tabs, paint, sections, selection) —
#: always with `can_ask=False` (see that method), since `agy`'s headless
#: print mode has no protocol message for pausing a tool call on an
#: interactive decision.
UDS_ALLOWED_ACTIONS = ("run_plugin", "publish_panel", "viewer_action")

#: Mirrors `serve.py`'s `INTERNAL_MAX_BODY` for the same reason: a published
#: panel is a result summary, already capped upstream, and a run_plugin
#: payload is a few fields and some numbers. One megabyte is far above
#: anything legitimate.
UDS_MAX_MESSAGE_BYTES = 1024 * 1024

#: How long a connection may take to deliver its one request line.
UDS_READ_TIMEOUT_S = 30

#: At most this many requests dispatched at once. `plugins.py` separately
#: bounds actual plugin subprocesses to `MAX_CONCURRENT_RUNS` (2, machine-wide);
#: this bounds the CHANNEL itself — accepted connections whose dispatch has
#: not yet been handed to a thread — so a flood of connection attempts cannot
#: grow unboundedly before that inner limit is ever reached.
UDS_MAX_CONCURRENT = 4

#: How long a connection waits for a dispatch slot before being refused
#: outright, rather than queuing forever behind a flood.
UDS_QUEUE_TIMEOUT_S = 10

UDS_LISTEN_BACKLOG = 8

#: How long `close()` waits for handler tasks already in flight — accepted,
#: past identity and payload checks, mid dispatch or mid response — to finish
#: on their own before it cancels what is left. Bounded so a slow or stuck
#: plugin call cannot make `close()` itself hang; see the note on cancellation
#: in `_UdsLoopbackServer.close` for what cancelling it does and does not stop.
UDS_CLOSE_WAIT_S = 5

#: AF_UNIX's `sun_path` is ~104 bytes on macOS/BSD and 108 on Linux — and an
#: ordinary PointillViz checkout path can exceed that once a session id and a
#: filename are appended. This is a LENGTH fix, not a secrecy measure — the
#: identity check is that — so falling back outside `run_dir` when the
#: natural path is too long costs nothing.
_SUN_PATH_MAX = 100

#: Prefix of the fallback directory's random name — `mkdtemp` appends its own
#: entropy, this is only for a human scanning `/tmp` to see whose it is.
_FALLBACK_DIR_PREFIX = "pointillviz-antigravity-"


def _resolve_socket_path(run_dir):
    """Where this session's loopback socket lives, and what this call itself
    created — so `close()` can remove exactly that and nothing else.

    The preferred path is inside `run_dir`: that directory already belongs to
    this session alone, created and destroyed with it, so a socket file there
    needs no home of its own. Only when that path would exceed AF_UNIX's
    `sun_path` limit does this fall back — and the fallback is NOT a file
    dropped directly into the shared, world-writable system temp directory:
    it is a directory this call creates itself, with `tempfile.mkdtemp` —
    atomic, unique, and already mode 0700 by the stdlib's own guarantee, which
    the explicit `chmod` below merely states rather than repairs. Nothing else
    on the machine can already occupy that path, and nothing else has any
    reason to be inside it.

    Returns `(socket_path, created_dir_or_None)`. The second value is `None`
    on the `run_dir` path — this call created nothing but will create the
    socket file itself in `start()` — and the fallback directory's own path
    otherwise.
    """
    candidate = os.path.join(run_dir, ".antigravity-loop.sock")
    if len(candidate.encode("utf-8")) <= _SUN_PATH_MAX:
        return candidate, None
    import tempfile
    created_dir = tempfile.mkdtemp(prefix=_FALLBACK_DIR_PREFIX)
    os.chmod(created_dir, 0o700)
    return os.path.join(created_dir, "loop.sock"), created_dir


class _UdsLoopbackServer:
    """`run_plugin` and `publish_panel`, reached over a session-scoped
    Unix-domain socket instead of the token-bearing HTTP loopback.

    REUSES THE EXISTING SERVER-SIDE PATH ENTIRELY. `_dispatch` calls
    `backend.agent.run_plugin_from_tool` / `.publish_from_tool` — the SAME
    functions Claude's and Codex's HTTP handlers call, imported late to avoid
    the circular import `agent.py` already works around the same way for
    `agent_providers`. Nothing about policy, dataset/plugin/panel validation,
    dedup or execution is reimplemented here; this class is a TRANSPORT and a
    PEER CHECK in front of code that already exists — INCLUDING whatever that
    code validates in the payload dict, `atlas_composition` among it: this
    class never inspects the payload's fields, only its shape (a JSON object),
    so a key `run_plugin_from_tool` learns to accept reaches it with no
    change here.

    NO TOKEN CROSSES THE WIRE. The caller on the other end of the socket never
    presents a session id or a bearer — the session's `publish_token` is read
    from `self._port` (a real, in-process `SessionPort`) and passed to the
    reused functions from THIS TRUSTED SIDE, after the peer has been verified.
    The existing `secrets.compare_digest` check inside those functions still
    runs, unweakened, on every call — it is simply handed a token the UDS
    peer never had to know.

    ONE REQUEST PER CONNECTION, matching the existing `LoopbackPort`'s one
    HTTP call per action — the simplest shape that makes "check liveness on
    every request, including one already accepted before Close" trivial: a
    connection that outlives a single exchange does not exist to begin with.

    A REQUEST ID BINDS TO ITS PAYLOAD, HERE, BEFORE `_dispatch` EVER RUNS.
    `agent.run_plugin_from_tool`/`.publish_from_tool` dedupe purely by request
    id — a retry with the SAME id and a CHANGED payload silently joins the
    first run's result rather than re-executing, which is correct for a
    retried retry and wrong for a colliding one. This class does not touch
    that function to fix it — doing so would change behaviour Claude and
    Codex also depend on. Instead `_handle` remembers a canonical fingerprint
    of the payload/panel the FIRST time an id is seen and refuses outright,
    before a dispatch slot is even requested, if a later request reuses that
    id with a different one. The dict this lives in is cleared in `close()`;
    until then it grows with the number of distinct ids seen, exactly as
    `run_plugin_from_tool`'s own dedup table already does for the life of a
    session — not a new bound this class needed to invent.
    """

    def __init__(self, port):
        self._port = port
        self.socket_path = None
        self._created_dir_path = None
        self._server = None
        self._root_pid = None
        self._root_start_key = None
        self._expected_uid = os.getuid() if hasattr(os, "getuid") else None
        self._semaphore = None
        self._closed = False
        self._created_socket_path = False
        #: In-flight `_handle` tasks — accepted, past identity, mid dispatch,
        #: or waiting on a slot — so `close()` can wait for and then cancel
        #: exactly these, and nothing accepted after `close()` starts ever
        #: joins this set (the server stops accepting before this is read).
        self._tasks = set()
        #: `request_id -> sha256(canonical payload)`, checked and set
        #: synchronously (no `await` in between) so two concurrent requests
        #: for the same fresh id can never race each other into it.
        self._fingerprints = {}

    def bind_identity(self, root_pid, root_start_key):
        """Called once `agy` has actually started — see the ordering note in
        `AntigravityCLIRuntime.connect`. Every connection before this call is
        refused: `verify_peer` treats an unbound root exactly like any other
        lookup failure."""
        self._root_pid = root_pid
        self._root_start_key = root_start_key

    async def start(self):
        self._semaphore = asyncio.Semaphore(UDS_MAX_CONCURRENT)
        self.socket_path, self._created_dir_path = _resolve_socket_path(
            self._port.run_dir)
        # A stale file left at this exact path (only plausible if a prior
        # process crashed between creating this same `run_dir`-scoped path
        # and unlinking it — the fallback directory is always fresh, one
        # `mkdtemp` per instance) would make `bind` fail with "address
        # already in use" rather than silently succeeding against someone
        # else's socket.
        try:
            if os.path.exists(self.socket_path):
                os.unlink(self.socket_path)
        except OSError:
            pass
        self._server = await asyncio.start_unix_server(
            self._handle, path=self.socket_path, backlog=UDS_LISTEN_BACKLOG,
            limit=UDS_MAX_MESSAGE_BYTES)
        self._created_socket_path = True
        os.chmod(self.socket_path, 0o700)

    async def close(self):
        # Set FIRST and synchronously, before anything else in this method
        # awaits — a handler already past its own `_closed` check but not yet
        # past the (also synchronous, no intervening await) dispatch hand-off
        # is the only window this cannot close; everything after either point
        # sees `True`.
        self._closed = True
        if self._server is not None:
            self._server.close()
            try:
                await self._server.wait_closed()
            except Exception:                                   # noqa: BLE001
                pass
            self._server = None
        # No connection accepted AFTER this point can join `self._tasks` —
        # the server above has already stopped accepting. What is left is
        # bounded: waited for briefly, then cancelled. Cancelling a task
        # blocked on `loop.run_in_executor` stops THIS coroutine from
        # waiting on it; it does not, and cannot, reach into the OS thread
        # already running `_dispatch` and stop it mid-call — Python gives no
        # way to do that. That thread's own work (a tool run) carries the
        # session's run id, so Session.close() cancels it by process GROUP,
        # exactly as on the Claude/Codex path; this method does not change,
        # and does not need to change, that mechanism.
        pending = {t for t in self._tasks if not t.done()}
        if pending:
            _done, still_pending = await asyncio.wait(
                pending, timeout=UDS_CLOSE_WAIT_S)
            for t in still_pending:
                t.cancel()
            if still_pending:
                await asyncio.wait(still_pending, timeout=1)
        self._tasks.clear()
        self._fingerprints.clear()
        if self._created_socket_path:
            try:
                if os.path.exists(self.socket_path):
                    os.unlink(self.socket_path)
            except OSError:
                pass
            self._created_socket_path = False
        if self._created_dir_path:
            # Only ever the directory THIS instance created with `mkdtemp` in
            # `start()` — never `run_dir`, never a shared temp root. Removed
            # only once: `close()` twice must not raise on the second call.
            created_dir, self._created_dir_path = self._created_dir_path, None
            try:
                os.rmdir(created_dir)
            except OSError:
                pass

    # ---- one connection -----------------------------------------------

    async def _handle(self, reader, writer):
        task = asyncio.current_task()
        self._tasks.add(task)
        try:
            if self._closed:
                await self._respond(writer, ok=False,
                                    error="the runtime has been closed")
                return
            sock = writer.get_extra_info("socket")
            admitted, reason = verify_peer(
                sock, self._root_pid, self._root_start_key, self._expected_uid)
            if not admitted:
                # `reason` is a fixed, non-parameterised sentence from
                # `verify_peer` — never a value the peer supplied — but it
                # still goes only on the wire to the refused caller, never
                # into an event, a panel or a log line PointillViz persists.
                await self._respond(writer, ok=False,
                                    error="not authorised for this session")
                return
            try:
                line = await asyncio.wait_for(reader.readline(),
                                              UDS_READ_TIMEOUT_S)
            except asyncio.TimeoutError:
                await self._respond(writer, ok=False,
                                    error="request timed out")
                return
            except ValueError:
                # asyncio's own StreamReader enforces the `limit=` passed to
                # `start_unix_server` (UDS_MAX_MESSAGE_BYTES) BEFORE this
                # method ever sees a line: `readline()` raises
                # `LimitOverrunError`, which it wraps as `ValueError`, rather
                # than returning an overlong line. Without this except, that
                # would propagate out of `_handle` entirely — an unhandled
                # exception in the accept callback that closes the
                # connection with NO response at all, not the clean "request
                # too large" refusal the explicit length check just below
                # this block gives. That check is not wrong; it is simply
                # unreachable for a line that actually violates asyncio's
                # own limit, which is exactly the case this except covers.
                await self._respond(writer, ok=False,
                                    error="request too large")
                return
            if not line:
                await self._respond(writer, ok=False,
                                    error="no request received")
                return
            if len(line) > UDS_MAX_MESSAGE_BYTES:
                await self._respond(writer, ok=False,
                                    error="request too large")
                return
            try:
                req = json.loads(line)
            except ValueError:
                await self._respond(writer, ok=False,
                                    error="request must be JSON")
                return
            if not isinstance(req, dict):
                await self._respond(writer, ok=False,
                                    error="request must be a JSON object")
                return
            action = str(req.get("action") or "")
            if action not in UDS_ALLOWED_ACTIONS:
                await self._respond(
                    writer, ok=False,
                    error=f"unsupported action {action!r}; only "
                          f"{', '.join(UDS_ALLOWED_ACTIONS)} are carried by "
                          f"this channel")
                return
            request_id = str(req.get("request_id") or "")
            if request_id:
                fingerprint = self._fingerprint(action, req)
                seen = self._fingerprints.get(request_id)
                if seen is None:
                    self._fingerprints[request_id] = fingerprint
                elif seen != fingerprint:
                    await self._respond(
                        writer, ok=False,
                        error="request id already used with a different "
                              "payload; a retry must resend the SAME "
                              "request, not a new one under the old id")
                    return
            try:
                await asyncio.wait_for(
                    self._semaphore.acquire(), UDS_QUEUE_TIMEOUT_S)
            except asyncio.TimeoutError:
                await self._respond(writer, ok=False,
                                    error="the channel is busy; try again")
                return
            try:
                if self._closed:      # re-checked AFTER the (possibly long)
                                      # semaphore wait, for the same reason
                                      # it is checked before it
                    await self._respond(writer, ok=False,
                                        error="the runtime has been closed")
                    return
                loop = asyncio.get_running_loop()
                try:
                    result = await loop.run_in_executor(
                        None, self._dispatch, action, req)
                    await self._respond(writer, ok=True, result=result)
                except KeyError:
                    # The session is gone, closed, or the caller could not
                    # be told apart from one presenting a wrong token — the
                    # SAME refusal shape `run_plugin_from_tool` already
                    # gives an HTTP caller, for the same reason: a probe
                    # must not be able to enumerate sessions by the
                    # difference.
                    await self._respond(writer, ok=False,
                                        error="not authorised for this session")
                except ValueError as exc:
                    await self._respond(writer, ok=False, error=str(exc))
                except Exception as exc:                         # noqa: BLE001
                    await self._respond(
                        writer, ok=False,
                        error=f"{type(exc).__name__}: {exc}")
            finally:
                self._semaphore.release()
        except asyncio.CancelledError:
            # `close()` cancelled this handler while it waited on the
            # semaphore or on the executor — the connection gets no response
            # (the peer sees a closed socket, same as any other abrupt
            # shutdown) rather than a half-written one.
            pass
        finally:
            self._tasks.discard(task)
            try:
                writer.close()
            except Exception:                                   # noqa: BLE001
                pass

    def _fingerprint(self, action, req):
        """A canonical, order-independent digest of what this request id is
        FOR — the fields `_dispatch` actually acts on, nothing incidental —
        so two requests that mean the same thing hash the same regardless of
        JSON key order, and the raw payload is never itself kept around."""
        if action == "run_plugin":
            body = req.get("payload")
        elif action == "publish_panel":
            body = req.get("panel")
        elif action == "viewer_action":
            body = {"tool": req.get("tool"), "args": req.get("args")}
        else:                                                    # pragma: no cover
            body = None
        encoded = json.dumps(body, sort_keys=True, default=str).encode("utf-8")
        return hashlib.sha256(encoded).hexdigest()

    def _dispatch(self, action, req):
        """SYNCHRONOUS, run off the agent loop via `run_in_executor` — see
        the class docstring's note on blocking. Calls the same server-side
        functions the HTTP loopback calls; this method is a shape adapter
        between the wire request and their signatures, nothing more.
        """
        from backend import agent
        session_id = str(self._port.id or "")
        token = getattr(self._port, "publish_token", None) or ""
        request_id = str(req.get("request_id") or "")
        if action == "run_plugin":
            payload = req.get("payload")
            if not isinstance(payload, dict):
                raise ValueError("`payload` must be an object.")
            # `run_plugin_from_tool` returns `{"result": <the plugin's own
            # status/result/logs dict>}` — ITS OWN envelope, matching the
            # shape `LoopbackPort.start_plugin` unwraps ONCE from an HTTP
            # response body. This UDS channel already wraps whatever
            # `_dispatch` returns inside ITS OWN `{"ok": …, "result": …}`
            # envelope (`_respond`, below) — there being no HTTP status code
            # here to carry that signal instead. Returning
            # `run_plugin_from_tool`'s dict UNCHANGED would therefore leave
            # the plugin's actual result double-wrapped
            # (`{"result": {"result": {...}}}`), one layer deeper than
            # `UdsLoopbackPort.start_plugin` — deliberately as simple as
            # `LoopbackPort.start_plugin`, a single `isinstance` check and a
            # return — expects. Unwrapped here, once, so the two client
            # ports see the same shape from the two transports.
            return agent.run_plugin_from_tool(session_id, token, payload,
                                              request_id)["result"]
        if action == "publish_panel":
            return agent.publish_from_tool(session_id, token, req.get("panel"),
                                           request_id)
        if action == "viewer_action":
            # `can_ask=False` unconditionally — see `UDS_ALLOWED_ACTIONS`'s
            # comment. `apply_viewer_action_from_tool` never raises for a
            # policy refusal (Off, or Ask with no way to ask); it returns
            # `{"applied": False, "error": "..."}` like any other outcome, so
            # the model sees why rather than a bare transport failure.
            return agent.apply_viewer_action_from_tool(
                session_id, token, str(req.get("tool") or ""),
                req.get("args"), request_id, can_ask=False)
        raise ValueError(f"unsupported action {action!r}")          # pragma: no cover

    async def _respond(self, writer, *, ok, result=None, error=None):
        body = {"ok": ok}
        if ok:
            body["result"] = result
        else:
            body["error"] = error
        try:
            writer.write((json.dumps(body) + "\n").encode("utf-8"))
            await writer.drain()
        except Exception:                                        # noqa: BLE001
            pass


class AntigravityCLIRuntime:
    """One `agy` print-mode process, wrapped as an `AgentRuntime`."""

    # See ClaudeSDKRuntime.SUPPORTS_IMAGE_INPUT and
    # backend/agent_providers/__init__.py's interface docstring: False until
    # a real turn has shown a screenshot reaching the model, which has not
    # been done for `agy`. `send` below accepts `image_path` and ignores
    # it, purely so `agent.py::Session.send`'s uniform call does not have to
    # special-case this runtime; the flag staying False is what keeps that
    # branch unreached.
    SUPPORTS_IMAGE_INPUT = False

    # ---- probing (read-only, non-interactive, bounded) ---------------------

    @classmethod
    def probe(cls) -> dict:
        """Is `agy` present, and which version?

        Read-only and bounded. It runs `--version` and NOTHING else, a
        command that exits 0 quickly, writes no file, starts no process and
        consults no credential. Run with `_agy_env()`'s allowlisted
        environment, not an inherited one, which would hand `--version` this
        whole process's environment, including anything unrelated the
        operator's shell profile exports. `--version` consulting no
        credential is a claim about what the CLI does with what it is given;
        it is not a reason to give it more than that.

        AUTHENTICATION IS REPORTED AS `unknown`, ON PURPOSE. The CLI has no
        documented non-interactive status command whose unauthenticated
        behaviour this app has confirmed: `agy models` and `agy agents` show no
        `--output-format` in the binary's own help (1.1.25) — contradicting
        the vendor's CHANGELOG — and neither is run here, because either
        might consult the keyring and fall back to Google Sign-In. Reporting
        `unknown` is the honest answer and the panel already renders it. A
        probe that guessed `authenticated` would be a lie in a login card, and
        one that guessed `unauthenticated` would send a signed-in user to a
        login they do not need.
        """
        exe = find_cli()
        if not exe:
            return {"available": False, "failure": providers.NOT_INSTALLED,
                    "reason": ("The Antigravity CLI (`agy`) was not found. "
                               "Install it, or point " + AGY_ENV + " at it."),
                    "auth": {"state": providers.AUTH_UNKNOWN}}
        try:
            # THE SAME ALLOWLIST THE REAL TURN GETS, not a full inheritance —
            # a probe with no `env=` at all would hand `--version` this
            # process's ENTIRE environment, including anything the operator's
            # shell profile exports for unrelated tools. `--version` is
            # documented to consult no credential, but that is a claim about
            # what the CLI does with what it is given, not a reason to give it
            # more than `_agy_env()` already decided is enough to run at all.
            proc = subprocess.run([exe, "--version"], capture_output=True,
                                  text=True, timeout=PROBE_TIMEOUT_S,
                                  env=cls._agy_env(),
                                  stdin=subprocess.DEVNULL)
        except (OSError, subprocess.SubprocessError) as exc:
            return {"available": False, "failure": providers.PROBE_FAILED,
                    "reason": f"Could not run `agy --version`: {exc}",
                    "auth": {"state": providers.AUTH_UNKNOWN}}
        version = (proc.stdout or proc.stderr or "").strip().splitlines()
        version = version[0].strip() if version else ""
        return {
            "available": True,
            "failure": None,
            "reason": "",
            "version": f"agy {version}" if version else "agy",
            "auth": {
                "state": providers.AUTH_UNKNOWN,
                # DECLARED, not inferred: this interface offers no read-only
                # question that answers "is anybody signed in". Without this
                # flag the honest answer (`unknown`) would render as
                # `logged_out` and lock a signed-in user out of a CLI that
                # works. With it, the provider is selectable and labelled
                # "sign-in state unknown" — never "signed in".
                providers.AUTH_UNDETERMINABLE: True,
                "mode": providers.MODE_UNKNOWN,
                "mode_label": "",
                "label": "",
                "reason": ("PointillViz cannot read this CLI's sign-in state: "
                           "`agy models` and `agy agents` expose no "
                           "machine-readable output in 1.1.25, and any other "
                           "query risks a browser sign-in. If you are signed "
                           "in, this runtime works; if not, it will say so on "
                           "the first turn."),
                "hint": "agy",
                # The card offers it without blocking the panel: nothing here
                # can tell whether it is needed.
                "sign_in": True,
                "cli": exe,
            },
        }

    #: `agy` has no sign-in subcommand: its documentation signs in when plain
    #: `agy` starts, and plain `agy` is an interactive program. See agent_login.
    LOGIN_NEEDS_TERMINAL = True

    @classmethod
    def login_argv(cls):
        """The command the card's button starts, or None when there is no CLI."""
        exe = find_cli()
        return [exe] if exe else None

    @classmethod
    def login_env(cls):
        """The allowlist every `agy` gets, plus what a sign-in alone needs."""
        env = cls._agy_env()
        env.update({name: os.environ[name] for name in AGY_LOGIN_ENV_EXTRA
                    if name in os.environ})
        env.setdefault("TERM", "xterm-256color")
        return env

    @classmethod
    async def models(cls):
        """Antigravity's model catalog — ONE entry, not a discovered list,
        but its effort levels ARE read off the CLI's own documentation.

        Claude's SDK returns a live catalog from `get_server_info()`; Codex's
        app-server answers `model/list`. `agy` has neither: version 1.1.25
        documents no machine-readable model-listing command —
        `agy models --help` and `agy agent --help` both show only
        `-h`/`--help`, no `--output-format`, so calling either for real would
        return prose meant for a terminal (and, per `probe()`'s docstring,
        risks a browser sign-in this app will not trigger). This method
        therefore does NOT call `agy` at all: no process, no query, no risk.

        What it returns is a single `default` entry standing in for "agy's
        own default model, however it is configured" — there is no version-
        pinned id to offer instead, so unlike Claude/Codex there is no
        `models.find(m => m.id === X)` this app can do. `efforts`, however,
        is not a guess: `agy --help` (1.1.25) documents a top-level
        `--effort` flag as "Reasoning effort for the current CLI session
        (low|medium|high)" — a closed three-value enum, read verbatim off the
        binary's own help text — and `agy changelog` confirms both `--effort`
        and `--model` are honoured in headless `-p`/stream-json runs as of
        1.1.10. So the three levels below are real, and `_argv` below
        forwards both flags when the panel sets them; `model_settings`
        (agent_providers/__init__.py) then refuses any OTHER effort value
        before a session is even created, which is the correct behaviour for
        a runtime whose CLI would refuse it too.

        If a future `agy` version documents a real model-listing interface,
        it belongs here, read the same bounded and read-only way `probe()`
        reads `--version` — with `_agy_env()`'s allowlist, never an inherited
        environment.
        """
        return {
            "models": [{
                "id": "default",
                "label": "Antigravity default",
                "description": ("agy's own default model and configuration. "
                                "This runtime has no documented model-listing "
                                "interface, so PointillViz cannot offer a more "
                                "specific choice — see AntigravityCLIRuntime"
                                ".models()'s docstring."),
                "efforts": ["low", "medium", "high"],
                "default_effort": None,
                "is_default": True,
            }],
            "efforts": ["low", "medium", "high"],
        }

    # ---- lifecycle ---------------------------------------------------------

    def __init__(self, port, config, request_tool_use, transport_factory=None):
        self._port = port
        self._config = config
        #: ACCEPTED AND NEVER CALLED. The constructor signature is the
        #: registry's, not a claim: this provider's documented interface has no
        #: message on which a tool call can be paused, so there is nothing for
        #: the gate to answer. Policy is enforced instead at the MCP boundary
        #: by `agent_mcp_stdio`, where an ASK becomes a refusal. Kept as an
        #: attribute so the day a handshake exists there is one place to
        #: wire it.
        self._request_tool_use = request_tool_use
        self._transport_factory = transport_factory
        self._t = None
        self._version = ""
        self._conversation_id = None
        self._interrupted = False
        self._interrupted_at = 0.0
        #: The interrupt grace ran out without a `result`. Makes the session
        #: drop this runtime, and makes `stream` close the process tree.
        self._grace_expired = False
        #: An INSTANCE copy of the module default.
        self._interrupt_grace_s = INTERRUPT_GRACE_S
        #: Set by `interrupt()`, read by `_messages_bounded()` — see there for
        #: why a flag alone cannot do this job. Created fresh by
        #: `_messages_bounded` for each turn; `None` between turns, which is
        #: why `interrupt()` guards the call.
        self._interrupt_signal = None
        #: Prose deltas, flushed before every boundary.
        self._buf = []
        #: step_index -> the tool step's identity, so an ACTIVE/DONE pair (or a
        #: repeated ACTIVE) yields ONE drawer entry.
        self._tool_steps = {}
        #: step_index -> that step's own usage dict. Last write per index wins,
        #: which is what makes a repeated ACTIVE/DONE harmless.
        self._step_usage = {}
        #: Tool steps currently ACTIVE, for `should_discard_after_interrupt`.
        self._active_tools = set()
        #: The previous turn's CUMULATIVE result usage, for differencing.
        self._usage_baseline = None
        #: Notes gathered at connect, surfaced through `describe()`.
        self._notes = []
        #: The session-scoped UDS server carrying run_plugin/publish_panel —
        #: see `_UdsLoopbackServer`. `None` until `connect()` starts it.
        self._loopback = None

    def describe(self) -> str:
        """One line for the record, including what has not been proven.

        The session emits this as a `policy` status, which the panel renders as
        a visible note. It says so here rather than in a comment because a
        reader of the notebook months from now needs to know that this
        provider's workspace wiring has never been confirmed against a real
        `agy`.
        """
        parts = [self._version or "agy"]
        parts.extend(self._notes)
        return " · ".join(p for p in parts if p)

    def diagnostics(self):
        return {} if self._t is None else self._t.diagnostics()

    def should_discard_after_interrupt(self) -> bool:
        """Is a tool step open right now?

        Asked by `agent.Session.interrupt` BEFORE it drains the turn. The
        documented protocol offers no command-scoped cancellation, and the
        vendor's CHANGELOG records a released bug where a stopped tree's
        descendants kept running while the CLI reported them killed. So while a
        tool step is open, Stop throws the whole runtime away rather than
        trusting a report. During prose it does not: there is no command to
        strand, and the user keeps their conversation.

        A grace that EXPIRED is the same answer for a stronger reason: the CLI
        was asked to stop and said nothing at all, so nothing it says later is
        worth keeping a conversation for.
        """
        return bool(self._active_tools) or self._grace_expired

    # ---- the run-scoped workspace -----------------------------------------

    def _write_workspace(self):
        """PointillViz's own agent and MCP config, inside the run directory.

        NOTHING under `~/.gemini` is read or written. The user's global
        Antigravity configuration — their MCP servers, agents, rules, plugins
        and permission policy — belongs to their terminal work, and applying it
        to an in-app assistant would make this session's behaviour depend on
        files nobody expects to be read here. `inheritCustomizations: false`
        says the same thing to the CLI.

        OFFICIAL: `<workspace>/.agents/agents/<name>/agent.md` and
        `<workspace>/.agents/mcp_config.json` are the documented workspace
        paths. UNVERIFIED: that agy 1.1.25 discovers either of them, and
        whether folder trust gates that discovery. Failing to write them is
        fatal here — a session that silently ran without its tools would look
        like a model that refuses to work.
        """
        run_dir = self._port.run_dir
        agents_dir = os.path.join(run_dir, ".agents", "agents", AGENT_NAME)
        try:
            os.makedirs(agents_dir, exist_ok=True)
            with open(os.path.join(agents_dir, "agent.md"), "w",
                      encoding="utf-8") as fh:
                fh.write(self._agent_md())
            with open(os.path.join(run_dir, ".agents", "mcp_config.json"), "w",
                      encoding="utf-8") as fh:
                json.dump(self._mcp_config(), fh, indent=2)
        except OSError as exc:
            raise AntigravityProtocolError(
                f"could not write the run-scoped Antigravity workspace: {exc}")
        self._notes.append("workspace agent + MCP config written (discovery "
                           "unverified against a real agy)")
        self._notes.append(LOOPBACK_NOTE)
        if self._config.model or self._config.effort:
            # HONEST, NOT SILENT. `--model`/`--effort` ARE documented flags
            # (see `models()`'s and `_argv`'s docstrings) and ARE forwarded —
            # but whether `agy` actually applies them the way this app
            # expects is UNVERIFIED, exactly like everything else this
            # provider's workspace wiring claims. Said here rather than left
            # implicit, in the one place a reader of the record will actually
            # look: the `policy` status line every session emits from
            # `describe()`.
            chosen = ", ".join(x for x in (
                f"model={self._config.model}" if self._config.model else "",
                f"effort={self._config.effort}" if self._config.effort else "",
            ) if x)
            self._notes.append(
                f"{chosen} forwarded to agy as documented flags "
                "(never confirmed against a live turn)")

    def _agent_md(self) -> str:
        """The custom agent: YAML frontmatter, then the system prompt.

        OFFICIAL: the markdown body compiles into the agent's system prompt,
        delimited by an H1.
        """
        return (
            "---\n"
            f"name: {AGENT_NAME}\n"
            "description: PointillViz in-application analysis assistant.\n"
            "subagent: false\n"
            # Do not absorb the user's own skills, rules, plugins, subagents or
            # MCP servers. UNVERIFIED whether this also suppresses the
            # workspace-local MCP config written beside it.
            "inheritCustomizations: false\n"
            "---\n"
            "\n"
            "# PointillViz\n"
            "\n"
            + self._config.system_prompt.strip() + "\n"
            + PROMPT_APPENDIX
        )

    def _mcp_config(self) -> dict:
        """How `agy` is to start our tool server, and with what.

        NO SESSION SECRET IS HERE, AND THIS IS THE WHOLE POINT.

        `mcp_config.json` is a FILE, written to disk in plaintext inside a
        directory the agent itself can read and list, and it stays there for
        the life of the run directory. So nothing placed in its `env` may be
        a credential — and `POINTILLVIZ_UDS_SOCKET` is not one: it is a
        filesystem PATH, exactly as safe to write down as the loopback URL
        Codex's inline config already carries. The session bearer token
        never appears here, never crosses to `agy` or any process it spawns,
        and is used only inside THIS server process, after the peer
        connecting to that path has been verified — see
        `_UdsLoopbackServer`.

        Codex receives its MCP server INLINE over a protocol request, so its
        secrets cross a pipe and never a filesystem. Antigravity has no
        equivalent — no `--mcp-config` flag, no documented environment
        indirection — so the config file is the only channel FOR ANYTHING,
        including a socket path, and a path needs no such protection to begin
        with.
        """
        return {
            "mcpServers": {
                MCP_SERVER_NAME: {
                    "command": sys.executable,
                    "args": ["-m", "backend.agent_mcp_stdio"],
                    "cwd": self._port.run_dir,
                    "env": self._mcp_env(),
                }
            }
        }

    def _mcp_env(self) -> dict:
        """The tool server's environment. Four names, none of them a secret.

        Everything here is safe to write to disk: a run directory, an import
        path, a matplotlib backend, a plugin directory, and a socket PATH
        — not a token, not a URL with a bearer embedded, not a session id, no
        inherited process environment.
        """
        env = {
            "POINTILLVIZ_RUN_DIR": self._port.run_dir,
            "PYTHONPATH": ROOT,
            "MPLBACKEND": "Agg",
        }
        plugins_dir = os.environ.get("POINTILLVIZ_PLUGINS_DIR")
        if plugins_dir:
            env["POINTILLVIZ_PLUGINS_DIR"] = plugins_dir
        if self._loopback is not None:
            env["POINTILLVIZ_UDS_SOCKET"] = self._loopback.socket_path
        return env

    @staticmethod
    def _agy_env() -> dict:
        """The environment ANY `agy` invocation gets — the real turn AND the
        read-only `--version` probe alike — an ALLOWLIST, never a full
        inheritance.

        `agy` needs a real environment — `HOME` above all, because that is how
        it reaches the OS keyring where the user's sign-in lives — but "a real
        environment" is not the same claim as "every variable this process
        happens to have". `AGY_ENV_ALLOWLIST` names exactly what `agy` is
        documented to need; see the constant for the reasoning behind each
        entry and what is deliberately left off it.

        A STATICMETHOD, so `probe()` — a classmethod with no session, no
        instance, nothing to be `self` — can reach the SAME allowlist rather
        than inventing a second, narrower one for one call site and drifting
        from this one. `--version` almost certainly needs less than a full
        turn does, but a second curated list is a second thing to keep
        justified and in sync; reusing this one costs nothing a real turn
        does not already pay, and it is still a strict allowlist, not the
        inheritance this method exists to refuse.

        NOT `dict(os.environ)` MINUS THIS APP'S OWN NAMES. Such a blocklist
        protects against the secrets this file happens to know about — its
        own loopback token and session id — and against nothing else: an
        OPENAI_API_KEY, an AWS credential or a GitHub token in the operator's
        shell would walk straight through to a coding agent with a full
        shell. An allowlist cannot make that mistake by omission; a name not
        on it is simply never copied, known or unknown.
        """
        return {name: os.environ[name] for name in AGY_ENV_ALLOWLIST
                if name in os.environ}

    def _argv(self, exe):
        """The documented multi-turn print-mode invocation.

        OFFICIAL, all from the installed binary's own `--help`:
          --input-format        stream-json reads one NDJSON message per line
                                from stdin and runs a turn for each
          --output-format       stream-json; required by the input format
          --add-dir             add a directory to the workspace (repeatable)
          --agent               agent for the current CLI session

        NO `-p`. `--print` is documented as "run a single prompt
        non-interactively and print the response" — a SINGLE prompt. The
        multi-turn form is `--input-format stream-json` on its own, which is
        what "runs a turn for each" describes. Passing both asks for one turn
        and many turns at once, and which of the two wins is not documented.

        `--model` AND `--effort`, WHEN SET. Both are OFFICIAL, from the same
        `--help`: "Model for the current CLI session" and "Reasoning effort
        for the current CLI session (low|medium|high)" — and `agy changelog`
        confirms both are honoured in headless `-p`/stream-json runs as of
        1.1.10. See `models()`'s docstring for the full evidence trail.
        `self._config.effort` cannot be anything but `low`/`medium`/`high` by
        the time it reaches here — `agent_providers.model_settings` already
        refused anything else, against exactly the three-value catalog
        `models()` returns — and `self._config.model` was already checked as
        a SHAPE (no leading '-', no whitespace, no shell metacharacter) by the
        same function, and is passed as a literal argv element, never through
        a shell, so there is no injection surface even for an id this runtime
        does not recognise.

        NEVER `--dangerously-skip-permissions`.
        """
        argv = [exe,
                "--input-format", "stream-json",
                "--output-format", "stream-json",
                "--agent", AGENT_NAME]
        if self._config.model:
            argv += ["--model", self._config.model]
        if self._config.effort:
            argv += ["--effort", self._config.effort]
        for path in self._config.workspace_dirs:
            argv += ["--add-dir", path]
        return argv

    async def connect(self):
        exe = find_cli()
        if exe is None and self._transport_factory is None:
            raise AntigravityProtocolError("the Antigravity CLI was not found")
        # THE LOOPBACK LISTENS BEFORE `agy` EXISTS, on purpose: its socket
        # path has to be inside `_write_workspace()`'s `mcp_config.json`, and
        # that file has to be on disk before `agy` is spawned to read it.
        # Every connection is refused until `bind_identity` runs below — an
        # unbound root is not a special case in `verify_peer`, it is just
        # another lookup that fails closed.
        self._loopback = _UdsLoopbackServer(self._port)
        await self._loopback.start()
        try:
            self._write_workspace()
            self._t = (self._transport_factory() if self._transport_factory
                      else NdjsonTransport(self._argv(exe), cwd=self._port.run_dir,
                                          env=self._agy_env()))
            await self._t.start()
        except BaseException:
            # `agent.Session.start()` has no cleanup path of its own for a
            # `connect()` that raises partway — true for every provider here,
            # not something this file can change — so a listening socket
            # left behind by a failed connect would otherwise leak silently
            # until the run directory itself is cleaned up. Closed here,
            # inside the one method that opened it, then the original
            # failure is re-raised unchanged.
            loopback, self._loopback = self._loopback, None
            try:
                await loopback.close()
            except Exception:                                   # noqa: BLE001
                pass
            raise
        # Bound to the ACTUAL spawned process, read straight back with the
        # same platform call `verify_peer` will use to re-check it on every
        # connection — not assumed, not derived from the argv this file
        # built. A transport with no real `pid` (a test double) simply
        # leaves the loopback unbound, which is the same fail-closed state
        # as before this line ran.
        root_pid = getattr(self._t, "pid", None)
        if root_pid is not None:
            info = proc_instance(root_pid)
            if info is not None:
                self._loopback.bind_identity(root_pid, info.start_key)

    async def send(self, prompt: str, image_path: str = None):
        """One user turn.

        OFFICIAL: only `user` events are accepted on stdin, with `content` as a
        string or a list of text blocks. `control_request`/`control_response`
        are refused by the CLI with exit code 2, which is why this app's
        approval decisions never travel this way.

        `image_path`, when given, is ACCEPTED AND IGNORED — never sent. This
        matches the signature `ClaudeSDKRuntime.send`/`CodexAppServerRuntime
        .send` carry, so `agent.py::Session.send`'s uniform
        `self._runtime.send(prompt, image_path=image_path)` call does not
        need a per-provider branch. It is reached at all only when
        `SUPPORTS_IMAGE_INPUT` is True, which for this runtime it never is
        (see that flag) — so in practice this parameter is always `None`
        here. It is not wired up because it cannot honestly be: any
        image-delivery shape chosen here would be pure invention rather than
        something read off a documented interface or a live process, unlike
        every other claim this file makes.
        """
        self._interrupted = False
        self._grace_expired = False
        self._interrupt_signal = None
        self._buf = []
        self._tool_steps = {}
        self._step_usage = {}
        self._active_tools = set()
        await self._t.send_obj({"event": "user",
                                "message": {"content": prompt}})

    async def interrupt(self):
        """Stop the turn. There is no protocol message for this.

        SIGINT to the GROUP, then the stream waits a bounded time for the
        `result` the CLI should still produce — see `_messages_bounded` for
        how a read already in flight when this runs is still bounded, not just
        one started afterwards. `close()` escalates if the group does not go.
        A provider's acknowledgement is not a proof that its command stopped —
        see `should_discard_after_interrupt`.
        """
        self._interrupted = True
        self._interrupted_at = asyncio.get_running_loop().time()
        if self._interrupt_signal is not None:
            self._interrupt_signal.set()
        signal_group = getattr(self._t, "signal_group", None)
        if callable(signal_group):
            signal_group(signal.SIGINT)

    async def close(self):
        # The loopback is closed UNCONDITIONALLY, before the early return
        # below — `connect()` starts it BEFORE `self._t` exists, so a
        # connect that fails partway (workspace write, agy spawn) can leave
        # `self._t` at `None` while a real listening socket is still up.
        # Returning early on `self._t is None` would leak exactly that
        # socket and its accept task.
        if self._loopback is not None:
            loopback, self._loopback = self._loopback, None
            try:
                await loopback.close()
            except Exception:                                   # noqa: BLE001
                pass
        if self._t is None:
            return
        transport, self._t = self._t, None
        try:
            await transport.close()
        except Exception:                                       # noqa: BLE001
            pass

    def is_fatal(self, exc: BaseException) -> bool:
        """A transport failure the process cannot be reused after."""
        return isinstance(exc, (ConnectionError, AntigravityProtocolError,
                                BrokenPipeError))

    # ---- detail, without raw parameters ------------------------------------

    @staticmethod
    def _detail(name: str, tool_info: dict) -> str:
        """One drawer line — never a raw payload, never a foreign command.

        `tool_info.output` is NEVER read: it is the tool's whole result, it can
        be a file, a page or somebody's data, and events.jsonl is permanent.

        `tool_info.parameters` is treated by WHOSE TOOL IT IS:

          OUR OWN `mcp__pointillviz__*`  values are shown. These schemas are
                                         defined in `agent_tools`, they carry
                                         dataset names, plugin names and panel
                                         kinds, and the drawer exists to say
                                         which of them ran on what.
          ANYTHING ELSE                  KEY NAMES ONLY. A native `run_command`
                                         carries the literal shell line, which
                                         may hold a path, a URL, an inline
                                         credential or a fragment of the user's
                                         data. That is exactly the class of
                                         value this record must not accumulate,
                                         so the drawer says which parameters
                                         existed and not what was in them.

        This is deliberately STRICTER than the Claude and Codex adapters, which
        show a command line through `agent_policy.describe_call`.
        """
        params = (tool_info or {}).get("parameters")
        if not isinstance(params, dict) or not params:
            return ""
        ours = str(name or "").startswith("mcp__" + MCP_SERVER_NAME + "__")
        if not ours:
            names = ", ".join(sorted(str(k) for k in params)[:8])
            return f"({names})"[:DETAIL_CHARS]
        shown = []
        for key in sorted(params):
            value = params[key]
            if isinstance(value, (str, int, float)) and not isinstance(value, bool):
                shown.append(f"{key}={str(value).replace(chr(10), ' ')}")
        return ", ".join(shown)[:DETAIL_CHARS]

    @staticmethod
    def _qualify(name: str) -> str:
        """A tool name as `agent_policy` spells it.

        The policy auto-allows this app's own tools by the
        `mcp__pointillviz__` PREFIX, so a name that does not carry it is a name
        the policy will treat as somebody else's. UNVERIFIED: how agy 1.1.25
        actually names an MCP tool in `tool_info.name`. Three spellings are
        recognised — already-qualified, `server/tool`, `server__tool` — and a
        bare tool name of ours is qualified. Anything else is passed THROUGH
        UNCHANGED rather than force-fitted, because inventing our prefix for a
        tool that is not ours would auto-allow a stranger.
        """
        name = str(name or "")
        if name.startswith("mcp__"):
            return name
        for sep in ("/", "__"):
            if sep in name:
                server, _, tool = name.partition(sep)
                if server == MCP_SERVER_NAME and tool in ENABLED_TOOLS:
                    return QUALIFIED.format(tool)
                return name
        if name in ENABLED_TOOLS:
            return QUALIFIED.format(name)
        return name

    # ---- usage --------------------------------------------------------------

    @staticmethod
    def _clean_usage(raw) -> dict:
        """The five documented counts, as numbers. Nothing else survives."""
        if not isinstance(raw, dict):
            return {}
        out = {}
        for field in USAGE_FIELDS:
            value = raw.get(field)
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                out[field] = value
        return out

    def _turn_usage(self, result_usage) -> dict:
        """What THIS TURN used. One turn, never a session and never an account.

        TWO SOURCES, IN ORDER, and no guessing between semantics:

        1. `step_update.usage`, which is OFFICIALLY per step. Summed over the
           steps of this turn and correlated by `step_index`, so an ACTIVE
           followed by a DONE — or a repeated ACTIVE — counts once.
        2. `result.usage`, which the documentation describes as the
           conversation's accounting. In a multi-turn session that is
           CUMULATIVE, so it is differenced against the previous turn's
           snapshot. The first turn of a conversation has no baseline and the
           cumulative figure IS the turn's.

        If neither yields a safe attribution, USAGE IS OMITTED. A wrong number
        in a scientific record is worse than no number, and this runtime does
        not infer semantics from whether values happened to rise or fall — a
        negative difference means the cumulative assumption was wrong, and the
        answer to that is silence, not a repaired guess.

        NEVER PERSISTED, by construction: cumulative session totals, account
        limits, credit balances, reset timestamps, plan names. The baseline is
        held in memory for differencing and never emitted.
        """
        cumulative = self._clean_usage(result_usage)
        # THE BASELINE MOVES ON EVERY RESULT, whichever source is used below.
        # Advanced only when the cumulative branch ran, it would go stale on a
        # turn measured from step usage — and the next turn without step
        # usage would then difference against a snapshot two turns old and
        # report roughly double. The baseline tracks the CLI's counter, not
        # this app's choice of source.
        baseline, self._usage_baseline = self._usage_baseline, (
            cumulative or self._usage_baseline)

        stepwise = {}
        for usage in self._step_usage.values():
            for field, value in usage.items():
                stepwise[field] = stepwise.get(field, 0) + value
        if stepwise:
            return {"tokens": stepwise}

        if not cumulative:
            return {}
        if baseline is None:
            # No snapshot to difference against. On the FIRST turn of a
            # conversation that is correct — the running total is this turn's.
            # After a resume it is not knowable, which is why `connect` leaves
            # the baseline None only for a conversation this process started.
            return {"tokens": dict(cumulative)}
        delta = {}
        for field, value in cumulative.items():
            previous = baseline.get(field, 0)
            if value < previous:
                return {}               # not cumulative after all: say nothing
            delta[field] = value - previous
        return {"tokens": delta} if any(delta.values()) else {}

    # ---- the stream ---------------------------------------------------------

    def _flush(self):
        """Emit whatever prose is buffered. Returns 0 or 1 events."""
        if not self._buf:
            return []
        text, self._buf = "".join(self._buf), []
        return [("text", {"text": text})] if text.strip() else []

    def _tool_event(self, step):
        """One tool step -> one `tool` event, or none.

        TWO IDENTIFIERS EXIST HERE AND THEY ARE NOT THE SAME THING.

        THE DRAWER ID is `step_index`, the protocol's own per-conversation
        counter. It answers "have I already drawn a row for this call?" and
        nothing else. It is scoped to one conversation and one turn, it is
        reset by `send`, and it is correlated here — never name-and-arguments,
        which is why two identical calls in one turn are two rows.

        THE EXECUTION ID is `run_plugin`'s `request_id`, and it lives entirely
        in `agent_tools` / the server-side loopback. WHAT IT ACTUALLY PROTECTS
        AGAINST, precisely: a RETRY OF THE SAME HTTP CALL WITHIN ONE LIVE
        SESSION. The server keeps a map of in-flight and completed request ids,
        so a client that resends — a timeout, a dropped connection, a model
        that repeats itself — joins the run already in progress instead of
        starting a second subprocess.

        WHAT IT DOES NOT PROTECT AGAINST, stated because assuming otherwise
        would be a real correctness error: it is NOT replay deduplication. The
        id is generated per call; a fresh id is a fresh execution by design. It
        does not survive a server restart, it does not dedupe across sessions,
        and replaying a recorded notebook re-runs nothing because replay reads
        events and never calls a tool. Nothing here or in the drawer makes a
        second identical `run_plugin` in a LATER turn idempotent — that would
        need a caller-stable key, which no provider supplies.
        """
        index = step.get("step_index")
        if index is None:
            # Without an index there is no stable identity, and emitting would
            # risk a duplicate drawer row for one call. UNVERIFIED whether agy
            # ever omits it.
            return []
        info = step.get("tool_info") if isinstance(step.get("tool_info"), dict) else {}
        name = self._qualify(info.get("name") or step.get("tool_name") or "")
        state = str(step.get("state") or "").upper()
        if state == "ACTIVE":
            self._active_tools.add(index)
        else:
            self._active_tools.discard(index)
        if index in self._tool_steps:
            return []
        self._tool_steps[index] = name
        if not name:
            return []
        # publish_panel produces its own panel; a drawer line would say the
        # same thing twice. Same rule on Claude and Codex.
        if name == QUALIFIED.format(SUPPRESSED_TOOL) or name == SUPPRESSED_TOOL:
            return []
        return [("tool", {"name": name, "detail": self._detail(name, info)})]

    async def stream(self):
        """NDJSON messages as `(kind, fields)` until this turn ends.

        EXACTLY ONE `done` leaves this generator per turn: it is produced by
        `result` and by nothing else, and the generator returns immediately
        afterwards. If the process ends without a `result` — an unexpected EOF
        — one `done` with `error: True` is produced instead, because a session
        whose pump simply stops is a session stuck at `running`.
        """
        done_sent = False
        async for msg in self._messages_bounded():
            event = str(msg.get("event") or "")

            if event == "init":
                init = msg.get("init") if isinstance(msg.get("init"), dict) else {}
                self._conversation_id = (msg.get("conversation_id")
                                         or init.get("conversation_id")
                                         or self._conversation_id)
                continue

            if event == "step_update":
                step = msg.get("step_update")
                if not isinstance(step, dict):
                    continue
                kind = str(step.get("step_type") or "")
                index = step.get("step_index")
                usage = self._clean_usage(step.get("usage"))
                if usage and index is not None:
                    # Last write per index wins: an ACTIVE and its DONE
                    # describe ONE step, so a repeat replaces rather than adds.
                    self._step_usage[index] = usage
                if kind == "agent_response":
                    delta = step.get("text_delta")
                    if isinstance(delta, str) and delta:
                        self._buf.append(delta)
                    continue
                if kind == "tool":
                    # Prose written before the tool call must reach the
                    # notebook BEFORE the drawer row, or the record reads out
                    # of order.
                    for pair in self._flush():
                        yield pair
                    for pair in self._tool_event(step):
                        yield pair
                continue

            if event == "result":
                result = msg.get("result") if isinstance(msg.get("result"), dict) else {}
                for pair in self._flush():
                    yield pair
                self._conversation_id = (result.get("conversation_id")
                                         or self._conversation_id)
                status = str(result.get("status") or "").upper()
                # STOPPED IS NOT FAILED. `_interrupted` is set only by this
                # runtime's own `interrupt()`, which the session reaches only
                # when the user pressed Stop.
                interrupted = self._interrupted or status in ("INTERRUPTED",
                                                              "CANCELED")
                done = {
                    "error": (False if interrupted
                              else status not in ("SUCCESS", "")),
                    "interrupted": bool(interrupted),
                }
                turns = result.get("num_turns")
                if isinstance(turns, int) and not isinstance(turns, bool):
                    done["turns"] = turns
                seconds = result.get("duration_seconds")
                if isinstance(seconds, (int, float)) and not isinstance(seconds, bool):
                    done["seconds"] = round(float(seconds), 1)
                measured = self._turn_usage(result.get("usage"))
                if measured:
                    done["usage"] = measured
                done_sent = True
                yield "done", done
                return

            # An event this vocabulary does not know. Ignored on purpose: the
            # notebook renders named fields, and a provider that grows a
            # sixth event kind must have it added here deliberately rather
            # than arriving as something nobody can render or replay.

        if not done_sent:
            # EOF, or the interrupt grace ran out, without a `result`. One
            # `done`, still exactly one.
            if self._grace_expired:
                # The CLI was asked to stop and did not answer within the
                # grace. Nothing more will be believed from it, and a wedged
                # process must not outlive the turn that gave up on it: the
                # transport is closed here, which escalates SIGTERM then
                # SIGKILL to the whole group. `should_discard_after_interrupt`
                # then tells the session to drop this runtime too.
                await self.close()
            for pair in self._flush():
                yield pair
            yield "done", {"error": not self._interrupted,
                           "interrupted": bool(self._interrupted)}

    async def _messages_bounded(self):
        """The transport's messages, with a DEADLINE once Stop was pressed.

        THE CASE THIS MUST HANDLE: `interrupt()` is called precisely
        WHEN NOTHING MORE IS ARRIVING — which means the read this generator is
        already awaiting, at the moment Stop is pressed, is almost always the
        one that needs to become bounded. A flag checked only BETWEEN
        iterations — `if self._interrupted: …` before starting each await —
        never observes a change that happens WHILE the previous await is still
        in flight, so it would silently keep waiting unbounded regardless of
        what `INTERRUPT_GRACE_S` claims.

        So the in-flight read is raced against `self._interrupt_signal`, an
        `asyncio.Event` that `interrupt()` sets directly — which DOES wake an
        already-suspended wait, because it is a second thing being waited on,
        not a flag being polled. Before the signal fires this blocks exactly
        like an unbounded read. Once it fires, every subsequent wait
        for the next message is bounded by whatever remains of
        `INTERRUPT_GRACE_S`, measured from the moment `interrupt()` ran — not
        reset per message — so the CLI still gets the whole grace to answer
        with a `result`, and no single message can restart the clock.
        """
        loop = asyncio.get_running_loop()
        iterator = self._t.messages().__aiter__()
        self._interrupt_signal = asyncio.Event()
        if self._interrupted:
            self._interrupt_signal.set()
        signalled = asyncio.ensure_future(self._interrupt_signal.wait())
        next_msg = asyncio.ensure_future(iterator.__anext__())
        try:
            while True:
                if not signalled.done():
                    await asyncio.wait({next_msg, signalled},
                                       return_when=asyncio.FIRST_COMPLETED)
                    if not next_msg.done():
                        continue     # only the signal fired; bound it below
                else:
                    left = (self._interrupt_grace_s
                           - (loop.time() - self._interrupted_at))
                    if left <= 0:
                        self._grace_expired = True
                        return
                    done, _ = await asyncio.wait({next_msg}, timeout=left)
                    if next_msg not in done:
                        self._grace_expired = True
                        return
                try:
                    msg = next_msg.result()
                except StopAsyncIteration:
                    return
                yield msg
                next_msg = asyncio.ensure_future(iterator.__anext__())
        finally:
            next_msg.cancel()
            signalled.cancel()


#: Appended to PointillViz's own system prompt by this runtime alone. How the
#: tools are ADDRESSED is a property of the runtime carrying them.
PROMPT_APPENDIX = """
## Addressing these tools

PointillViz's tools reach you through an MCP server named `pointillviz`:
`list_datasets`, `describe_dataset`, `describe_sections`, `get_view_context`,
`list_plugins`, `run_plugin`, `list_analyses`, `read_analysis`,
`publish_panel`.

Write any analysis script into the run directory and run it there. Read a
figure back to check it came out before you publish it.
"""
