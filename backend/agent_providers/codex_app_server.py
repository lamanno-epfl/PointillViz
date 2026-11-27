"""ChatGPT Codex as an `AgentRuntime`, over the official app-server.

`codex app-server` is a long-lived process speaking JSON-RPC 2.0 on stdio —
the same backend the Codex VS Code and JetBrains extensions talk to. Messages
are newline-delimited JSON and, on the wire, carry no `"jsonrpc"` member.

The names below are read off the protocol's own schema
(`codex app-server generate-json-schema`, codex-cli 0.144.2) rather than
guessed:

    thread/start                          open a conversation
    thread/resume                         reopen a saved one (continued notebook)
    turn/start                            one user turn
    turn/interrupt                        stop it (needs threadId AND turnId)
    item/agentMessage/delta               streamed prose, token-sized
    item/reasoning/textDelta              streamed thinking
    item/started / item/completed         typed items, incl. commandExecution
    item/commandExecution/requestApproval a server→client REQUEST
    turn/completed                        the turn ended
    thread/tokenUsage/updated             tokens, not dollars

## Authentication — PointillViz holds nothing

Credentials belong to the Codex installation. This module never asks for,
receives or stores a password, an OAuth or refresh token, or an API key, and
never reads a credential file. It asks `account/read`, which answers with a
non-secret description of the CURRENT mode, and shows that. Two officially
supported ways to be authenticated therefore both work without any change
here or anywhere else in PointillViz:

  * a ChatGPT login the user made with `codex login` — reported as
    `account.type == "chatgpt"`, mapped to the neutral `subscription` mode;
  * an OpenAI API key the user configured for Codex OUTSIDE PointillViz —
    whatever `account/read` calls it, mapped through `ACCOUNT_TYPES`.

Anything that map has not seen is reported as `unknown` rather than guessed,
and nothing is ever inferred from the shape or contents of a token.

## Deltas

Codex streams prose token by token — many events a second, a few characters
each. One notebook event each would put hundreds of nodes in the panel and
hundreds of lines in `events.jsonl` for a single paragraph. So they are
buffered and flushed as whole `text` events. What matters is WHEN,
because a flush that comes late reorders the record: the buffer is flushed
before any other item is announced, at turn end, on interrupt and on error.
"""

from __future__ import annotations

import asyncio
import json
import collections
import os
import re
import shutil
import sys
import time
import uuid

from backend import agent_providers as providers
# The same one-line description of a call that the Claude path puts in a tool
# event, so the method drawer reads identically whichever runtime filled it.
from backend.agent_policy import describe_call

#: Where the CLI lives when it is not on PATH. The desktop app ships it, and a
#: user who installed only the app has no `codex` on PATH — but does have a
#: working login, which is the case this exists for.
#: The PointillViz checkout, for the tool server's PYTHONPATH.
ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

BUNDLED_PATHS = (
    "/Applications/ChatGPT.app/Contents/Resources/codex",
)

#: `account.type` as the app-server reports it → the neutral mode. Only values
#: actually observed are mapped; see the module docstring.
ACCOUNT_TYPES = {
    "chatgpt": providers.MODE_SUBSCRIPTION,
    "apikey": providers.MODE_API_KEY,
    "api_key": providers.MODE_API_KEY,
}

PROBE_TIMEOUT_S = 10
CONNECT_TIMEOUT_S = 30
REQUEST_TIMEOUT_S = 60

#: How long the stream may wait for `turn/completed` after an interrupt before
#: it gives up. The app-server normally answers a `turn/interrupt` with a
#: completed turn; if it does not, the generator must end anyway — the session
#: would otherwise sit with `running` true until its pump is cancelled from
#: outside.
INTERRUPT_GRACE_S = 15

#: How much of the app-server's stderr is kept for diagnosis. A ring buffer,
#: read on a task of its own so a chatty process can never block the protocol,
#: and NEVER put into an event or the record: it is a vendor's log, it may
#: contain paths and identifiers nobody agreed to store, and the notebook is a
#: scientific record rather than a place to dump one.
#: How long Codex may take to start our tool server before it gives up.
MCP_STARTUP_TIMEOUT_S = 20

#: asyncio's StreamReader defaults to 64 KiB per line, and one app-server line
#: can be far larger: `mcpServerStatus/list` answers with the FULL tool schemas
#: of every configured MCP server, which on a machine with the bundled Codex
#: plugins is hundreds of kilobytes. The default turns that into
#: `ValueError: Separator is not found` inside the reader task — the transport
#: dies and every pending request times out with no usable error anywhere.
#: As with the Claude provider's MAX_BUFFER_SIZE, it is a ceiling on a buffer,
#: not an allocation.
STDIO_LINE_LIMIT = 16 * 1024 * 1024

#: How many protocol events the diagnosis buffer keeps. It records the SHAPE
#: of the conversation and nothing else — direction, message class, method,
#: id, time — so that a turn which stalls can be explained without a wire log.
#: Never parameters, prompts, tool arguments, results, tokens or credentials,
#: and never a whole message: it exists to answer "what was the app-server
#: waiting for", and that question needs a method name, not a payload. It goes
#: to no event, no record and no frontend.
DIAG_ENTRIES = 200

#: The ONLY item fields the diagnosis buffer may keep, beyond the message
#: shape. Chosen against the protocol schema: a `mcpToolCall` item carries
#: `server`, `tool`, `status` (inProgress|completed|failed) and `error.message`
#: — which is where a refused tool call says why. Everything else that item
#: carries — `arguments`, `result`, `appContext` — is content and stays out.
DIAG_ITEM_FIELDS = ("type", "id", "server", "tool", "status")

#: A refusal message is a sentence, not a payload. Truncated so a vendor that
#: ever echoes an argument into it cannot turn this buffer into a copy of one.
DIAG_ERROR_CHARS = 200

STDERR_LINES = 40
STDERR_LINE_CHARS = 400

#: How long, or how much, prose may sit in the buffer before its whole
#: paragraphs are emitted ahead of the message's end (`_flush_paragraphs`).
#: Short enough that a long answer still appears paragraph by paragraph.
DELTA_FLUSH_S = 0.25
DELTA_FLUSH_CHARS = 400

#: A blank line: where one paragraph of markdown ends and the next begins.
_BLANK_LINE = re.compile(r"\n[ \t]*\r?\n")


def _paragraph_cut(text: str) -> int:
    """The index just past the last blank line in `text` that is outside any
    ``` fence and any $$ formula, or 0 when there is none: the one kind of
    place a message's markdown can be split without breaking what it says."""
    cut = 0
    for m in _BLANK_LINE.finditer(text):
        head = text[:m.start()]
        if head.count("```") % 2 == 0 and head.count("$$") % 2 == 0:
            cut = m.end()
    return cut

CLIENT_NAME = "pointillviz"
CLIENT_VERSION = "0.1.0"

#: The MCP server name Codex is told to start our tools under. It prefixes the
#: tool names the model sees, which is why it is short and why the prompt below
#: has to name it.
MCP_SERVER_NAME = "pointillviz"

#: Which PointillViz tools Codex may call, and on what terms. An OPT-IN list:
#: a tool added to the registry later is invisible here until somebody decides
#: it belongs, which is the opposite of what a blanket
#: `default_tools_approval_mode` would do.
#:
#: The app-server refuses any MCP tool whose approval mode it was never told —
#: "user rejected MCP tool call", with no prompt it can route to a client that
#: is not a person. `approve` is the documented value for "run it".
#:
#: It holds every tool of the registry: `agent_mcp_claude` hands the SDK
#: `build_tools(session)` unfiltered, and a tool admitted for one runtime and
#: refused for the other — the same tool, the same body, the same run
#: directory — would be an inconsistency, not a risk boundary.
#:
#: `run_plugin` starts a subprocess with limits from a plugin's manifest, and
#: that subprocess is reaped only by `_kill_group` in the process that started
#: it. Started from this MCP child, which the app-server owns and destroys at
#: session teardown, it would detach and run on under SIGTERM and SIGKILL
#: alike. So `SessionPort.start_plugin` routes it over the loopback and the
#: SERVER starts it, which is what makes the in-process path safe too.
#:
#: WHAT IT IS NOT: a new permission. `agent_policy` auto-allows every
#: `mcp__pointillviz__` call by prefix, run_plugin included, so this runs
#: unattended on the Claude path too. Granting it here is parity with that
#: decision, not a widening of it. Whether a tool that starts a subprocess
#: should instead require an approval is a real question, it applies to BOTH
#: runtimes, and it is deliberately not answered here.
#:
#: `read_analysis` writes the full payload of every entry it reads into
#: runs/<id>/analyses/ — containment bounds where it writes, not how much —
#: and it runs unattended on both paths. Any size or per-session quota on
#: that has to be PROVIDER-NEUTRAL and bound both paths at once, because a
#: bound on one is not a bound.
#:
#: And nothing here weakens the gate: `agent_mcp_stdio` asks
#: `agent_policy.decide` before every tool body, for every one of them, with
#: `allow_commands=False` hardcoded — stricter than the in-process path, where
#: the user's Mode control can widen it. The loopback route asks a SECOND time,
#: on the server's own side of the process boundary.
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
TOOL_APPROVAL_MODE = "approve"

#: Built from ENABLED_TOOLS so the list the model reads is the list it is
#: granted: told that `publish_panel` is unavailable, Codex obeys — it
#: answers in chat prose and tells the user publishing is unavailable.
#: Codex also DEFERS MCP tools behind its tool search
#: (`tool_search_always_defer_mcp_tools`), so the model may not see them
#: until it looks: the second paragraph says they exist and how to load them.
PROMPT_APPENDIX = f"""
## Addressing these tools

PointillViz's tools reach you through an MCP server named `pointillviz`, which
your runtime starts for this session: {", ".join(f"`{n}`" for n in ENABLED_TOOLS)}.
All of them work, `publish_panel` included — it is how every result reaches
the user's notebook.

Your runtime may load MCP tools on demand: if a `pointillviz` tool is not in
your tool list yet, search for it by name with your tool search and load it.
Never conclude a PointillViz tool is unavailable, and never fall back to
reporting results only as chat text, before you have searched for it.

You have a full shell as well: write your analysis to a file in the working
directory and run it.
"""


def find_cli():
    """The Codex binary, or None. Looks; does not run anything."""
    exe = shutil.which("codex")
    if exe:
        return exe
    for path in BUNDLED_PATHS:
        if os.path.isfile(path) and os.access(path, os.X_OK):
            return path
    return None


class StdioTransport:
    """One `codex app-server` subprocess, as request/notify/respond.

    Kept apart from the runtime so the runtime can be driven by a recorded
    conversation instead of a process.
    """

    def __init__(self, argv, cwd=None):
        self._argv = argv
        self._cwd = cwd
        self._proc = None
        self._next_id = 0
        self._pending = {}                 # id -> Future(result)
        self._inbox = asyncio.Queue()      # server-initiated messages
        self._reader = None
        self._errs = collections.deque(maxlen=STDERR_LINES)
        self._err_reader = None
        self._diag = collections.deque(maxlen=DIAG_ENTRIES)
        self._t0 = time.monotonic()

    async def start(self):
        self._proc = await asyncio.create_subprocess_exec(
            *self._argv, cwd=self._cwd, limit=STDIO_LINE_LIMIT,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE)
        self._reader = asyncio.create_task(self._read())
        self._err_reader = asyncio.create_task(self._read_stderr())

    async def _read_stderr(self):
        """Drain stderr into a ring buffer, on its own task.

        Draining matters even if nobody reads it: a pipe nobody empties fills,
        and a process blocked writing to a full stderr stops answering on
        stdout — the protocol would simply stall with no error anywhere.
        """
        while True:
            line = await self._proc.stderr.readline()
            if not line:
                return
            self._errs.append(line.decode("utf-8", "replace")
                              .rstrip()[:STDERR_LINE_CHARS])

    def note(self, direction, kind, method=None, mid=None, item=None):
        """One line of protocol shape, plus an allowlist of item fields.

        `item` is passed only for `item/started` and `item/completed`, and only
        the names in `DIAG_ITEM_FIELDS` are taken from it — never `arguments`,
        never `result`. The error message is kept because a refusal explains
        itself there, truncated because it is a sentence and not a channel.
        """
        entry = {"t": round(time.monotonic() - self._t0, 3),
                 "dir": direction, "class": kind, "method": method, "id": mid}
        if isinstance(item, dict):
            for name in DIAG_ITEM_FIELDS:
                if item.get(name) is not None:
                    entry[name] = item[name]
            err = item.get("error")
            if isinstance(err, dict) and err.get("message"):
                entry["error"] = str(err["message"])[:DIAG_ERROR_CHARS]
            elif isinstance(err, str):
                entry["error"] = err[:DIAG_ERROR_CHARS]
            if item.get("exitCode") is not None:
                entry["exitCode"] = item["exitCode"]
        self._diag.append(entry)

    def diagnostics(self):
        return list(self._diag)

    def stderr_tail(self):
        """The last few stderr lines, for a human diagnosing a failure."""
        return list(self._errs)

    async def _read(self):
        while True:
            line = await self._proc.stdout.readline()
            if not line:
                break
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            rid = msg.get("id")
            method = msg.get("method")
            if rid is not None and ("result" in msg or "error" in msg):
                # A RESPONSE to something we asked. Routed by id, unchanged.
                self.note("in", "response", None, rid)
                fut = self._pending.pop(rid, None)
                if fut is not None and not fut.done():
                    fut.set_result(msg)
            else:
                # A REQUEST carries an id and expects an answer; a NOTIFICATION
                # has none and expects silence. The difference decides whether
                # ignoring it blocks the far side, so it is recorded as such.
                item = None
                if method in ("item/started", "item/completed"):
                    item = (msg.get("params") or {}).get("item")
                self.note("in", "request" if rid is not None else "notification",
                          method, rid, item)
                await self._inbox.put(msg)
        # The process ended: wake anything still waiting rather than hanging.
        for fut in self._pending.values():
            if not fut.done():
                fut.set_exception(ConnectionError("the Codex app-server exited"))
        self._pending.clear()
        await self._inbox.put(None)

    async def request(self, method, params=None, timeout=REQUEST_TIMEOUT_S):
        self._next_id += 1
        rid = self._next_id
        fut = asyncio.get_running_loop().create_future()
        self._pending[rid] = fut
        msg = {"id": rid, "method": method}
        if params is not None:
            msg["params"] = params
        self.note("out", "request", method, rid)
        self._proc.stdin.write((json.dumps(msg) + "\n").encode())
        await self._proc.stdin.drain()
        reply = await asyncio.wait_for(fut, timeout)
        if "error" in reply:
            raise CodexProtocolError(reply["error"])
        return reply.get("result") or {}

    async def respond(self, request_id, result):
        self.note("out", "response", None, request_id)
        self._proc.stdin.write(
            (json.dumps({"id": request_id, "result": result}) + "\n").encode())
        await self._proc.stdin.drain()

    async def respond_error(self, request_id, code, message):
        """Refuse a request we have no handler for.

        Silence is the one answer a JSON-RPC peer cannot act on: it waits.
        Whatever we cannot do, we must say we cannot do — that is the whole
        difference between a turn that fails visibly and one that hangs.
        """
        self.note("out", "error", None, request_id)
        self._proc.stdin.write(
            (json.dumps({"id": request_id,
                         "error": {"code": code, "message": message}}) + "\n")
            .encode())
        await self._proc.stdin.drain()

    async def messages(self):
        """Server-initiated notifications and requests, until the process ends."""
        while True:
            msg = await self._inbox.get()
            if msg is None:
                return
            yield msg

    async def close(self):
        for task in (self._reader, self._err_reader):
            if task is not None:
                task.cancel()
        if self._proc is not None and self._proc.returncode is None:
            try:
                self._proc.stdin.close()
            except Exception:                                   # noqa: BLE001
                pass
            self._proc.terminate()
            try:
                await asyncio.wait_for(self._proc.wait(), 5)
            except asyncio.TimeoutError:
                self._proc.kill()
        self._proc = None


class CodexProtocolError(RuntimeError):
    """A JSON-RPC error from the app-server."""


class CodexAppServerRuntime:
    """One Codex thread, translated into the notebook's vocabulary."""

    PROMPT_APPENDIX = PROMPT_APPENDIX

    # Same rule as ClaudeSDKRuntime.SUPPORTS_IMAGE_INPUT. The image travels as
    # a `data:image/png;base64,...` URI in the `url` field — see `send()`.
    # `{"type":"image","path":...}` is refused by the app-server ("missing
    # field `url`"), and a `file://` URL for `url` is accepted by the
    # app-server but rejected downstream by the model API itself ("Expected a
    # valid URL, but got a value with an invalid format"), because OpenAI's
    # backend has no access to this machine's filesystem.
    SUPPORTS_IMAGE_INPUT = True

    def should_discard_after_interrupt(self) -> bool:
        """Must this runtime be thrown away to make a Stop actually stop?

        ONLY WHEN A NATIVE COMMAND IS STILL RUNNING, and that is the whole
        refinement. `turn/interrupt` ends the TURN but not the shell command
        the model launched: a loop keeps running after Stop and dies only
        with the app-server. The protocol offers no command-scoped
        cancellation — `command/exec/terminate` belongs to the
        client-initiated `command/exec` family and wants an id the CLIENT
        supplied, and a model command item's own `processId` is null — so
        taking down the process this app owns is the only handle there is.

        That handle costs the process: the next message starts a new
        app-server and reopens the thread from Codex's own store
        (`thread/resume`), or, if Codex cannot reopen it, starts a new one
        that is sent the notebook's record. Paying that for a Stop pressed
        during prose or reasoning would be paying it for nothing — there is no
        command to strand and `turn/interrupt` is sufficient. So the price is
        paid only when there is something to buy: an item this turn opened and
        has not closed.

        Asked by `agent.Session.interrupt` BEFORE it drains the turn, because
        draining is exactly when the `item/completed` that empties this set
        arrives. A command that finished on its own a moment before Stop is
        not a reason to discard anything.

        A runtime without this method is untouched — the Claude SDK's own
        `interrupt()` reaches its own child, so it keeps its conversation
        across a Stop and should.
        """
        return bool(self._active_commands)

    # ---- probing -----------------------------------------------------------

    @classmethod
    def probe(cls, transport_factory=None) -> dict:
        """Is Codex installed, and which authentication mode is configured?

        Read-only and bounded: it starts the app-server, asks two questions and
        stops it again. It never logs anybody in and never touches a
        credential. `codex login` is the vendor's own command, run in the
        user's terminal or started by the card's button (backend/agent_login.py),
        exactly as with any other runtime here.
        """
        exe = find_cli()
        if not exe and transport_factory is None:
            return {"available": False, "failure": providers.NOT_INSTALLED,
                    "reason": ("The Codex CLI was not found. Install it, or "
                               "install the ChatGPT desktop app."),
                    "auth": {"state": providers.AUTH_UNKNOWN}}
        try:
            return asyncio.run(asyncio.wait_for(
                cls._probe_async(exe, transport_factory), PROBE_TIMEOUT_S))
        except Exception as exc:                                # noqa: BLE001
            return {"available": False, "failure": providers.PROBE_FAILED,
                    "reason": f"Could not ask the Codex app-server: {exc}",
                    "auth": {"state": providers.AUTH_UNKNOWN}}

    @classmethod
    async def _probe_async(cls, exe, transport_factory=None):
        transport = (transport_factory() if transport_factory
                     else StdioTransport([exe, "app-server"]))
        try:
            await transport.start()
            info = await transport.request("initialize", {
                "clientInfo": {"name": CLIENT_NAME, "version": CLIENT_VERSION}})
            account = await transport.request("account/read", {})
        finally:
            await transport.close()
        acc = (account or {}).get("account") or {}
        kind = str(acc.get("type") or "")
        signed_in = bool(kind)
        label = " · ".join(x for x in (acc.get("email") or "",
                                       acc.get("planType") or "") if x)
        return {
            "available": True,
            "failure": None,
            "reason": "",
            "version": cls._version(info),
            "auth": {
                "state": providers.AUTH_YES if signed_in else providers.AUTH_NO,
                "mode": (ACCOUNT_TYPES.get(kind, providers.MODE_UNKNOWN)
                         if signed_in else providers.MODE_NONE),
                "mode_label": kind,
                "label": label or kind,
                "hint": "codex login",
                # `codex login` itself points here on a remote machine: its
                # browser callback is on localhost, this flow has none.
                "hint_remote": "codex login --device-auth",
                # Whether the card can start the sign-in itself.
                "sign_in": bool(exe) and not signed_in,
            },
        }

    @classmethod
    def login_argv(cls):
        """The command the card's button starts, or None when there is no CLI."""
        exe = find_cli()
        return [exe, "login"] if exe else None

    @classmethod
    async def models(cls, transport_factory=None):
        """Catalog only: no thread, user prompt, MCP tools, or inference.

        `model/list` is paginated and describes the VENDOR catalog. Its
        `isDefault` and `defaultReasoningEffort` are what OpenAI ships, which
        is not the same question as what THIS installation runs when
        PointillViz sends no model — that lives in `~/.codex/config.toml` and
        is reported by `config/read`. The two can differ: the catalog may say
        the default model's effort is `low` while the installation's
        `model_reasoning_effort` is `high`, and a `thread/start` carrying no
        model then comes back saying `high`. So the local answer wins where it
        exists, and the vendor's stands where it does not; labelling an
        untouched control "Default (low)" when the turn will run at `high` is
        a plain misstatement about what is going to happen.
        """
        if transport_factory is None:
            exe = find_cli()
            if not exe:
                # The same sentence `probe` gives, rather than the TypeError
                # that `StdioTransport([None, …])` raises three frames down.
                raise RuntimeError("The Codex CLI was not found. Install it, "
                                   "or install the ChatGPT desktop app.")
            transport = StdioTransport([exe, "app-server"])
        else:
            transport = transport_factory()
        entries, cursor, seen = [], None, set()
        try:
            await transport.start()
            await transport.request("initialize", {
                "clientInfo": {"name": CLIENT_NAME, "version": CLIENT_VERSION}})
            while True:
                page = await transport.request("model/list", {
                    "limit": 100, "includeHidden": False, **({"cursor": cursor} if cursor else {})})
                for raw in page.get("data", []):
                    model = raw.get("model") or raw.get("id")
                    if not model or raw.get("hidden"):
                        continue
                    efforts = [e["reasoningEffort"] for e in raw.get("supportedReasoningEfforts", [])
                               if isinstance(e, dict) and e.get("reasoningEffort")]
                    entries.append({"id": model, "label": raw.get("displayName") or model,
                                    "description": raw.get("description") or "",
                                    "efforts": efforts, "default_effort": raw.get("defaultReasoningEffort"),
                                    "is_default": bool(raw.get("isDefault"))})
                cursor = page.get("nextCursor")
                if not cursor or cursor in seen:
                    break
                seen.add(cursor)
            try:
                config = (await transport.request("config/read", {})).get("config") or {}
            except Exception:                                   # noqa: BLE001
                config = {}      # an app-server too old to be asked; catalog stands
        finally:
            await transport.close()
        local_model, local_effort = config.get("model"), config.get("model_reasoning_effort")
        if local_model and any(e["id"] == local_model for e in entries):
            for entry in entries:
                entry["is_default"] = entry["id"] == local_model
        if local_effort:
            # Config's effort applies to whatever model runs, so it is the
            # default for every entry that can actually take it. An entry
            # whose list does not carry it keeps the vendor's answer rather
            # than being labelled with a level it would have to clamp.
            for entry in entries:
                if local_effort in entry["efforts"]:
                    entry["default_effort"] = local_effort
        return {"models": entries, "efforts": list(dict.fromkeys(e for m in entries for e in m["efforts"]))}

    @staticmethod
    def _version(info) -> str:
        """Whatever `initialize` said about itself, as one short string.

        Recorded into the session so a protocol that shifts under us is
        visible in the record rather than only in a puzzling failure. The
        app-server is marked experimental by its own `--help`.
        """
        info = info or {}
        # `userAgent` is "<our client name>/<APP-SERVER version> (os; arch) …".
        # Its first token verbatim reads like `pointillviz/0.144.2`, as if it
        # were OUR version — the opposite of what the line is for, and a
        # record that could not be searched for the runtime that wrote it.
        # Only the version is ours to keep; the rest of the string describes
        # the host.
        agent = str(info.get("userAgent") or "")
        head = agent.split(" ")[0] if agent else ""
        version = head.split("/", 1)[1] if "/" in head else ""
        return f"codex app-server {version}".strip() if version else "codex app-server"

    # ---- lifecycle ---------------------------------------------------------

    def __init__(self, port, config, request_tool_use, transport_factory=None):
        self._port = port
        self._config = config
        self._request_tool_use = request_tool_use
        self._transport_factory = transport_factory
        self._t = None
        self._thread_id = None
        #: True once `connect()` has reopened `config.resume_id`.
        self.resumed = False
        self._turn_id = None            # the CURRENT turn, for turn/interrupt
        self._version = ""
        self._interrupted = False
        #: Codex's own id for a call -> the request PointillViz routed it as.
        #: Kept because the answer must be addressed back to Codex's id, which
        #: is not the id the browser answers with.
        self._approvals = {}
        self._buf = []
        self._buf_at = 0.0
        #: Reasoning deltas, buffered separately from prose: the two are
        #: different channels and the notebook renders them in different
        #: places. See `_flush_thinking`.
        self._think = []
        #: Item ids already recorded as a tool call. Codex announces one call
        #: TWICE — `item/started` then `item/completed` — and both carry the
        #: same `tool`, so recording on presence alone would put every call in
        #: the notebook twice. See `_tool_event`.
        self._tool_items = set()
        #: NATIVE commands this turn opened and has not closed — the item ids
        #: of `commandExecution` items between their `item/started` and their
        #: `item/completed`. It is what `should_discard_after_interrupt` reads,
        #: and the only reason this runtime is ever thrown away. MCP tool calls
        #: are deliberately NOT in it: they run in a tool server this app owns
        #: and starts, and they end when it does.
        self._active_commands = set()

    def describe(self) -> str:
        return self._version

    def diagnostics(self):
        """Protocol shape for a human. Never reaches an event or the record."""
        return self._t.diagnostics() if self._t is not None else []

    async def connect(self):
        exe = find_cli()
        self._t = (self._transport_factory() if self._transport_factory
                   else StdioTransport([exe, "app-server"], cwd=self._port.run_dir))
        await self._t.start()
        info = await asyncio.wait_for(
            self._t.request("initialize", {
                "clientInfo": {"name": CLIENT_NAME, "version": CLIENT_VERSION}}),
            CONNECT_TIMEOUT_S)
        self._version = self._version_of(info)
        settings = {
            **({"model": self._config.model} if self._config.model else {}),
            "cwd": self._port.run_dir,
            # Explicit, and conservative on both axes. `untrusted` makes Codex
            # ask about anything its sandbox does not already cover, and
            # `read-only` means the sandbox covers very little — so requests
            # arrive at PointillViz's own gate, which is where the user's Mode
            # control lives. The two layers agree conservatively rather than
            # one quietly widening the other.
            "approvalPolicy": "untrusted",
            "sandbox": "read-only",
            "baseInstructions": self._config.system_prompt + PROMPT_APPENDIX,
            # The tools, as a server Codex starts itself. Injected PER THREAD
            # rather than written into ~/.codex/config.toml: the user's own
            # Codex configuration is theirs, and a tool server that outlives
            # the session it belongs to is a tool server pointed at a run
            # directory that no longer exists. Sent again on a resume, because
            # the server's environment names the session's CURRENT bearer.
            "config": {"mcp_servers": {MCP_SERVER_NAME: self._mcp_config()}},
        }
        resume = self._config.resume_id
        if resume:
            # A continued notebook reopens its own thread. Codex answers an
            # error for a thread it does not hold, which raises here, and the
            # session then starts a new thread instead.
            try:
                resume = str(uuid.UUID(str(resume)))
            except (ValueError, TypeError, AttributeError):
                raise CodexProtocolError({"message": "not a Codex thread id"})
            opened = await self._t.request("thread/resume", {
                **settings, "threadId": resume,
                # The notebook already shows the history; only the thread is
                # needed back.
                "excludeTurns": True,
            })
        else:
            opened = await self._t.request("thread/start", {
                **settings,
                # Kept in Codex's own thread store (~/.codex/sessions): that
                # copy is what `thread/resume` reopens when the notebook is
                # continued after this process is gone. The Claude CLI keeps
                # the same kind of copy under its own config directory.
                "ephemeral": False,
            })
        thread = opened.get("thread") or {}
        self._thread_id = thread.get("id") or thread.get("threadId") or resume
        if not self._thread_id:
            raise CodexProtocolError({"message": "thread/start returned no thread id"})
        self.resumed = bool(resume)

    def conversation_id(self):
        return self._thread_id

    def _version_of(self, info):
        return type(self)._version(info)

    def _child_env(self) -> dict:
        """The tool server's whole environment. Five names, all computed.

        The last three are the way back to the session — its id, its bearer
        and the loopback base URL. They are given to the child and to nothing
        else: the token is not in an event, the record, a tool result or a log
        line, and neither is the URL. Still no API key, no OAuth token, no
        inherited environment.
        """
        env = {
            "POINTILLVIZ_RUN_DIR": self._port.run_dir,
            "PYTHONPATH": ROOT,
            "MPLBACKEND": "Agg",
        }
        # The tool registry, when this server was pointed at one. `plugins_dir`
        # re-reads this variable on EVERY call, so a child without it resolves
        # to ROOT/plugins and reports a different set of installed tools than
        # the in-process path does — `list_plugins` disagreeing with itself
        # depending on which runtime asked. Forwarded, never invented: absent
        # here means absent there, and both fall back to the same default.
        plugins_dir = os.environ.get("POINTILLVIZ_PLUGINS_DIR")
        if plugins_dir:
            env["POINTILLVIZ_PLUGINS_DIR"] = plugins_dir
        token = getattr(self._port, "publish_token", None)
        base = os.environ.get("POINTILLVIZ_INTERNAL_URL") or ""
        if token and base and getattr(self._port, "id", None):
            env["POINTILLVIZ_SESSION"] = self._port.id
            env["POINTILLVIZ_PUBLISH_TOKEN"] = token
            env["POINTILLVIZ_INTERNAL_URL"] = base
        return env

    def _mcp_config(self) -> dict:
        """How Codex is to start our tool server, and with what.

        `env` is written out in full — three variables, all computed from
        values this app owns. It is deliberately NOT the process environment:
        an API key or an OAuth token that reached a tool server would have
        reached every shell command it can run, and this server needs neither.
        Whether the app-server merges this over its own environment or
        replaces it is the app-server's business; the server on the other end
        reads only these three names, so anything else that arrives is unused.
        """
        return {
            "command": sys.executable,
            "args": ["-m", "backend.agent_mcp_stdio"],
            "cwd": self._port.run_dir,
            "env": self._child_env(),
            "startup_timeout_sec": MCP_STARTUP_TIMEOUT_S,
            "enabled_tools": list(ENABLED_TOOLS),
            "tools": {name: {"approval_mode": TOOL_APPROVAL_MODE}
                      for name in ENABLED_TOOLS},
        }

    async def send(self, prompt: str, image_path: str = None):
        """`image_path`, when given, is a PNG already validated and written
        under this session's own run directory — see
        `ClaudeSDKRuntime.send`'s docstring for the shared contract. Appended
        as a second `input` item alongside the text block; only reached at
        all when `Session.send` has already checked `SUPPORTS_IMAGE_INPUT`
        (see that flag's own comment).
        """
        self._interrupted = False
        turn_input = [{"type": "text", "text": prompt}]
        if image_path is not None:
            # A `file://` URL passes the app-server's own JSON-RPC
            # validation but is rejected downstream by the model API itself
            # ("Expected a valid URL, but got a value with an invalid
            # format.") — OpenAI's backend has no access to this machine's
            # filesystem, so the bytes have to travel as a data: URI, the
            # same way Claude's image content block carries them.
            import base64
            with open(image_path, "rb") as fh:
                b64 = base64.b64encode(fh.read()).decode("ascii")
            turn_input.append({"type": "image", "url": f"data:image/png;base64,{b64}"})
        result = await self._t.request("turn/start", {
            "threadId": self._thread_id,
            "input": turn_input,
            **({"model": self._config.model} if self._config.model else {}),
            **({"effort": self._config.effort} if self._config.effort else {}),
        })
        turn = result.get("turn") or {}
        self._turn_id = turn.get("id")

    async def interrupt(self):
        self._interrupted = True
        self._interrupted_at = time.monotonic()
        if self._thread_id and self._turn_id:
            await self._t.request("turn/interrupt", {
                "threadId": self._thread_id, "turnId": self._turn_id})

    async def close(self):
        # Nothing can still be running once the process is gone, and a stale id
        # here would make the NEXT Stop discard a runtime for no reason.
        self._active_commands.clear()
        if self._t is not None:
            await self._t.close()
            self._t = None

    def is_fatal(self, exc: BaseException) -> bool:
        """The app-server died, or its stream ended under us."""
        return isinstance(exc, (ConnectionError, BrokenPipeError, EOFError))

    # ---- the stream --------------------------------------------------------

    def _tool_event(self, item: dict, method: str):
        """One typed item -> one `tool` event, or None. The whole rule.

        WHY THIS IS KEYED ON A FIELD, NOT ON A TYPE NAME. The method drawer is
        the record of HOW an answer was produced, and every MCP call this app
        makes — `describe_dataset`, `read_analysis`, `run_plugin` — has to
        reach it, or a published number looks as though it had come from no
        tool. Matching type names (`commandExecution`, `mcpToolCall`, or
        whatever the next release calls it) breaks on every rename. So the
        test is STRUCTURAL: an item that carries a `tool` IS a
        tool call, which is the same principle `agent_providers._state`
        follows — derived from fields, never from the wording.

        CORRELATION. Codex announces a call twice, `item/started` then
        `item/completed`, and both carry the same `tool` and the same `id`.
        Recording on presence alone would double every call in the record. The
        id is remembered, so the SECOND edge is silent. An item with no id
        cannot be correlated at all, so only its opening edge is taken —
        under-recording a nameless item beats claiming two calls happened.

        THE NAME IS THE POLICY'S. `Session._classify_tool` shortens it for
        display and asks `agent_policy.is_effectful` about the full one, and
        the `mcp__<server>__` prefix is what puts a tool on the allow list. A
        bare `describe_dataset` is not a name the policy knows — it would be
        marked effectful, and the drawer would flag a read as a change. So the
        server is composed back in, exactly as `agent_mcp_stdio.QUALIFIED`
        composes it going the other way. Without a server there is nothing
        truthful to compose, and the bare name's conservative misreading is
        the direction the policy documents preferring.
        """
        tool = str(item.get("tool") or "").strip()
        if not tool:
            # Not an MCP call. A shell command is still announced by its type,
            # because it has no `tool` field to be recognised by.
            if method == "item/started" and item.get("type") == "commandExecution":
                return "tool", {"name": "Bash",
                                "detail": str(item.get("command") or "")}
            return None
        key = str(item.get("id") or "")
        if key:
            if key in self._tool_items:
                return None
            self._tool_items.add(key)
        elif method != "item/started":
            return None
        server = str(item.get("server") or "").strip()
        name = f"mcp__{server}__{tool}" if server else tool
        # publish_panel gets its own `panel` event when it runs, so announcing
        # it here would show every published result twice — one line in the
        # drawer and the panel itself. The Claude path drops it for the same
        # reason and in the same words.
        if tool == "publish_panel":
            return None
        args = item.get("arguments")
        return "tool", {"name": name,
                        "detail": describe_call(name, args if isinstance(args, dict) else {})
                                  or server}

    def _track_command(self, item: dict, method: str) -> None:
        """Open and close the set of running native commands.

        `item/completed` arrives for a command that succeeded, one that failed
        and one that was killed alike — the status differs, the closing edge
        does not — so one `discard` covers all three and no separate failure
        path can leave an id behind.
        """
        if item.get("type") != "commandExecution":
            return
        item_id = item.get("id")
        if not item_id:
            return
        if method == "item/started":
            self._active_commands.add(item_id)
        else:
            self._active_commands.discard(item_id)

    def _flush_thinking(self):
        """Emit whatever reasoning is buffered. Returns 0 or 1 events.

        Separate from `_flush` because the two are different channels and must
        not be concatenated: prose is the answer, reasoning is the working, and
        the notebook renders them in different places.
        """
        if not self._think:
            return []
        text, self._think = "".join(self._think), []
        return [("thinking", {"text": text})] if text.strip() else []

    def _reasoning_event(self, item: dict, method: str):
        """A `reasoning` item's SHOWABLE text, if it has any. Usually none.

        Codex sends a started/completed pair for reasoning around most turns,
        and both often carry `summary: []` and `content: []` — the channel
        exists, nothing comes down it. So this
        takes text only where text is actually present, and emits nothing at
        all otherwise. An empty "Thinking" line is not a smaller version of
        the truth; it is a claim that the model reasoned and said nothing,
        which is a different and false statement.

        Only the fields Codex offers FOR DISPLAY are read — `summary` and
        `content`. Nothing else on the item is recorded, and no internal
        field is mined for something that looks like a thought.
        """
        if method != "item/completed" or item.get("type") != "reasoning":
            return []
        key = "reasoning:" + str(item.get("id") or "")
        if item.get("id") and key in self._tool_items:
            return []                       # the pair, not two entries
        parts = []
        for field in ("summary", "content"):
            for block in (item.get(field) or []):
                if isinstance(block, str):
                    parts.append(block)
                elif isinstance(block, dict):
                    # The same shape agentMessage uses: {"type": "text", …}.
                    parts.append(str(block.get("text") or ""))
        text = "\n\n".join(p for p in parts if p and p.strip())
        if not text.strip():
            return []
        if item.get("id"):
            self._tool_items.add(key)
        return [("thinking", {"text": text})]

    #: What may be carried out of the token payload: numbers and nothing else.
    #: A closed shape rather than a passthrough, because this lands in
    #: events.jsonl and stays there for as long as the notebook does.
    _USAGE_SCALARS = (int, float)

    def _usage(self, token_usage: dict) -> dict:
        """What THIS TURN used, in the runtime's own terms. Nothing else.

        ONE SOURCE, and deliberately one: `thread/tokenUsage/updated`, and out
        of it only `last` — the counts for the turn that just ran.
        `tokenUsage.total` is the thread's running sum and not a property of
        this turn; it is left out for the same reason everything below is.
        THE SCOPE IS THE TURN, and the notebook is a scientific record of one
        conversation. Account-wide facts do not belong in it, so this
        deliberately does NOT read `account/rateLimits/read` or
        `account/usage/read`, and nothing here persists rate-limit windows,
        reset timestamps, credit balances, lifetime totals, usage streaks or a
        plan name. Those describe a person's subscription, not an analysis,
        and writing them into every turn's record would put a standing account
        summary into a file whose whole purpose is to say what one question
        did. If they are ever shown, it belongs in transient status UI that
        persists nothing.
        NO PRICE, either. Codex reports tokens and no cost, and deriving
        dollars from a local price table would be a number in the record that
        nobody can reconcile with a bill. `cost_usd` stays null; the Claude
        path fills it from what its own SDK computed.
        """
        last = (token_usage or {}).get("last") or {}
        tokens = {str(k): v for k, v in last.items()
                  if isinstance(v, self._USAGE_SCALARS)
                  and not isinstance(v, bool)}
        return {"tokens": tokens} if tokens else {}

    def _flush(self):
        """Emit whatever prose is buffered. Returns 0 or 1 events."""
        if not self._buf:
            return []
        text, self._buf = "".join(self._buf), []
        self._buf_at = 0.0
        return [("text", {"text": text})] if text.strip() else []

    def _flush_paragraphs(self):
        """Emit the buffered prose up to its last whole paragraph; keep the rest.

        The panel renders each `text` event as markdown on its own, so a flush
        in the middle of a message may only cut where markdown can be cut: at a
        blank line outside a ``` fence and outside a $$ formula. A cut anywhere
        else would leave a formula's or a fence's delimiters in two halves,
        shown raw. With no such line yet, the prose waits for one or for the
        message's end (`_flush`, at the next boundary). Returns 0 or 1 events.
        """
        text = "".join(self._buf)
        cut = _paragraph_cut(text)
        if not cut:
            return []
        head, rest = text[:cut], text[cut:]
        self._buf = [rest] if rest else []
        self._buf_at = time.monotonic() if rest else 0.0
        return [("text", {"text": head})] if head.strip() else []

    async def stream(self):
        """App-server messages as `(kind, fields)` until this turn ends.

        Exactly one `done` leaves this generator per turn: it is produced by
        `turn/completed` and by nothing else, and the generator returns
        immediately afterwards. Token usage arrives in its own notification
        and is folded into that one `done` rather than emitted beside it.
        """
        usage = {}
        done_sent = False
        async for msg in self._messages_bounded():
            method = msg.get("method") or ""
            params = msg.get("params") or {}

            if method == "item/agentMessage/delta":
                delta = str(params.get("delta") or "")
                self._buf.append(delta)
                if self._buf_at == 0.0:
                    self._buf_at = time.monotonic()
                too_long = time.monotonic() - self._buf_at > DELTA_FLUSH_S
                # A paragraph can only end on a newline, so only a delta that
                # carries one can make a cut possible.
                if "\n" in delta and (too_long or sum(len(x) for x in self._buf) >= DELTA_FLUSH_CHARS):
                    for ev in self._flush_paragraphs():
                        yield ev
                continue

            if method == "item/reasoning/textDelta":
                # BUFFERED LIKE PROSE, in its own buffer. Codex streams this
                # the same way it streams an answer, and one event per token
                # would be one drawer line per token.
                delta = str(params.get("delta") or "")
                if delta:
                    self._think.append(delta)
                continue

            # Anything else is a boundary: prose that arrived before it must be
            # in the record before it, or the notebook reorders itself.
            for ev in self._flush():
                yield ev
            for ev in self._flush_thinking():
                yield ev

            if method in ("item/started", "item/completed"):
                item = params.get("item") or {}
                self._track_command(item, method)
                # A completed `reasoning` item may carry the summary Codex is
                # willing to show. Taken ONLY when it actually holds text —
                # the usual shape is `summary: []`, `content: []`, and an
                # empty drawer entry claiming the model thought about nothing
                # is worse than no entry.
                for ev in self._reasoning_event(item, method):
                    yield ev
                ev = self._tool_event(item, method)
                if ev is not None:
                    yield ev
            elif method == "thread/tokenUsage/updated":
                usage = (params.get("tokenUsage") or {}) or {}
            elif method.endswith("requestApproval"):
                await self._approve(msg)
            elif method == "turn/completed":
                turn = params.get("turn") or {}
                status = str(turn.get("status") or "")
                # Anything still buffered belongs BEFORE the receipt.
                for ev in self._flush():
                    yield ev
                for ev in self._flush_thinking():
                    yield ev
                # STOPPED IS NOT FAILED. `_interrupted` is set only by this
                # runtime's own `interrupt()`, which is reached only from the
                # panel's Stop — so it is the user's decision, reported as
                # itself. Without this, a Stop would close the entry with a
                # red glyph and an error receipt.
                #
                # `error` is then about the TURN's own outcome and nothing
                # else. A status this app has not seen stays an error whether
                # or not somebody pressed Stop.
                done = {
                    "error": (False if self._interrupted
                              else status not in ("completed", "")),
                    "interrupted": self._interrupted,
                    "turns": None,
                    "seconds": round((turn.get("durationMs") or 0) / 1000, 1),
                    # NO PRICE. Codex reports tokens and limits and no cost,
                    # and deriving dollars from a local price table would put
                    # a number in the record that nobody can reconcile with a
                    # bill. `usage` below carries what it does report.
                    "cost_usd": None,
                }
                measured = self._usage(usage)
                if measured:
                    done["usage"] = measured
                yield "done", done
                done_sent = True
                return
            elif method == "error":
                raise CodexProtocolError(params)
            elif msg.get("id") is not None:
                # A server→client REQUEST this client does not implement. It
                # gets a refusal, not silence: an unanswered request blocks the
                # turn, which is exactly the failure this branch exists to end.
                # No handler is guessed at here — the method name is recorded
                # and the caller is told plainly that it is unsupported.
                await self._t.respond_error(
                    msg.get("id"), -32601,
                    f"Method not found: {method!r} is not implemented by this "
                    f"client (PointillViz).")

        for ev in self._flush():
            yield ev
        if not done_sent:
            # The stream ended without a verdict — the process went away. The
            # session's error path owns this; it must not be dressed up as a
            # finished turn.
            raise ConnectionError("the Codex app-server stopped mid-turn")

    async def _messages_bounded(self):
        """The transport's messages, but never waiting forever after a Stop.

        A `turn/interrupt` is normally answered with a `turn/completed`. If
        it ever is not, this ends the stream
        instead of leaving the session holding `running` until something
        outside cancels its pump.
        """
        it = self._t.messages().__aiter__()
        while True:
            timeout = None
            if self._interrupted:
                left = INTERRUPT_GRACE_S - (time.monotonic() - self._interrupted_at)
                timeout = max(0.1, left)
            try:
                msg = await asyncio.wait_for(it.__anext__(), timeout)
            except StopAsyncIteration:
                return
            except asyncio.TimeoutError:
                raise ConnectionError(
                    "the Codex app-server did not finish the turn after Stop")
            yield msg

    async def _approve(self, msg):
        """One approval request, through PointillViz's own gate.

        Codex's id and PointillViz's id are different things and are kept
        apart: the gate is asked with Codex's id as a HINT, and the answer is
        addressed back to the request id Codex used, which is the only address
        it will accept.
        """
        params = msg.get("params") or {}
        codex_id = str(params.get("approvalId") or params.get("itemId") or "")
        command = str(params.get("command") or "")
        self._approvals[codex_id] = msg.get("id")
        allowed, _message = await self._request_tool_use(
            "Bash", {"command": command}, provider_request_id=codex_id or None)
        await self._t.respond(msg.get("id"),
                              {"decision": "accept" if allowed else "decline"})
