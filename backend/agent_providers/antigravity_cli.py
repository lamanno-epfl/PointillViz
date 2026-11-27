"""Antigravity CLI (`agy`) as an `AgentRuntime`.

Everything here is a fact about ONE interface: `agy` with NDJSON in and NDJSON
out, running the agent this module defines for the session:

    agy --input-format stream-json --output-format stream-json --agent pointillviz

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

A tool is named in the record as `agent_policy` names it, not as `agy` does:
`run_command` is `Bash`, `write_file` is `Write`, `mcp_pointillviz_run_plugin`
is `mcp__pointillviz__run_plugin`. `policy_call` is that mapping, and the gate
below decides on its result, so the drawer and the decision cannot disagree
about what a call was.

## The session's workspace

`agy` is started in the session's run directory and reads three files that
`connect()` writes there:

    .agents/agents/pointillviz/agent.md     the agent: the tools it may use and
                                            PointillViz's system prompt
    .agents/agents/pointillviz/hooks.json   the pre-tool hook (see Approvals)
    .agents/mcp_config.json                 PointillViz's tool server

Nothing under the user's own Antigravity configuration is read or written. The
session's permission settings travel on the command line (`--settings`), apply
to that one process and are saved nowhere.

## Approvals

`agy` has no message on which a tool call could be paused from outside:
`control_request` on stdin ends the session. What it does have is a PRE-TOOL
HOOK, a command it runs before EVERY tool call, its own tools and an MCP
server's alike, and whose answer it obeys. The agent's hook is
`antigravity_hook.py`. It carries the call over the session's Unix-domain
socket to `_UdsLoopbackServer`, which asks `Session.request_tool_use`: the same
gate, the same policy and the same approval bar as on Claude and Codex.

    ALLOW   the hook answers `auto_approve` and the call runs
    ASK     the approval bar is raised and the hook waits for the person
    DENY    the hook answers `deny`, and the model reads why

A hook that fails, answers anything else or outlives its time limit is a
refused call: `agy` runs nothing. `agy`'s own permission mode is set to ask
about everything (`--settings`), so a call the hook did not approve is not
approved by anything else.

`agent_mcp_stdio` applies the policy once more before it dispatches one of
PointillViz's own tools, on the far side of the process boundary.

## What this provider does NOT have, and does not pretend to have

REASONING. `agy` does not deliver reasoning text, only `thinking_tokens`, a
count. This runtime therefore never emits a `thinking` event. An empty
"Thinking" line is not a smaller truth; it is a different and false one.

A CANCEL MESSAGE. The protocol has none. `interrupt()` signals the process
GROUP and then escalates, which is why `connect()` starts the child with
`start_new_session=True`. `agy` answers the signal with a `result` and takes no
further turn, so the session discards the process and the next message reopens
the conversation in a new one (`--conversation`).

AN IMAGE IN A MESSAGE. A `user` event carries text only. An attached screenshot
is a file in the run directory, and `send()` tells the model where it is.

## What this provider DOES have: run_plugin and publish_panel

Reached over `_UdsLoopbackServer`, a session-scoped Unix-domain socket, not
the token-bearing HTTP loopback Claude and Codex use: `agy` has no way to hand
this process's MCP child an HTTP bearer, and a token written into
`.agents/mcp_config.json` would sit in a file the agent can read. The socket
path itself is not a secret; the caller connecting to it is identity-checked
(OS user, and the specific `agy` process this session spawned) before a byte
of its request is read, and the session's real `publish_token` is supplied
from THIS server's own memory afterward, never sent by, or to, the far side.
See `_UdsLoopbackServer`'s docstring for the exact boundary and what it does
and does not close.
"""

from __future__ import annotations

import asyncio
import collections
import hashlib
import json
import os
import re
import shlex
import shutil
import signal
import subprocess
import sys

from backend import agent_providers as providers
from backend.agent_policy import describe_call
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

#: How long `connect()` waits for `agy` to announce its session (`init`). It
#: arrives in a couple of seconds; a CLI that is signed out, or was given a
#: model it does not have, never sends one.
CONNECT_TIMEOUT_S = 45

#: How long the sign-in check may take. It asks the vendor's servers, so it is
#: the one part of a probe that a bad network can slow down.
AUTH_CHECK_TIMEOUT_S = 8

#: How long each of the two reads behind the model list may take.
MODELS_TIMEOUT_S = 12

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

#: The agent PointillViz defines for itself, workspace-locally: `agy` reads
#: `<workspace>/.agents/agents/<name>/agent.md`, whose YAML frontmatter names
#: the agent's tools and whose markdown body becomes its system prompt.
AGENT_NAME = "pointillviz"

#: `agy`'s own tools the agent is given, by the names its frontmatter takes.
#: An agent that lists none can read a file and call an MCP tool and nothing
#: else: it cannot write the analysis script the system prompt asks for, nor
#: run it. This is the set the other two runtimes have (files, a shell, the
#: web) and no more: no browser, no subagents, no scheduler. Every call of
#: every one of them passes the pre-tool hook first.
AGENT_TOOLS = (
    "view_file", "list_dir", "find_by_name", "grep_search",
    "write_to_file", "replace_file_content", "multi_replace_file_content",
    "run_command", "command_status", "send_command_input", "manage_task",
    "read_url_content", "search_web",
)

#: The hook file, beside `agent.md`. An agent with `inheritCustomizations:
#: false` reads the hooks its own frontmatter lists and not the workspace's.
HOOKS_FILE = "hooks.json"

#: The hook script, started by `agy` once per tool call.
HOOK_SCRIPT = os.path.join(_HERE, "antigravity_hook.py")

#: How long `agy` lets the hook run before it kills it and refuses the call.
#: Longer than the approval bar's own clock (`agent.PERMISSION_TIMEOUT_S`), so
#: a request nobody answers ends as the session's own denial, with its
#: reason, and never as a hook that was killed.
HOOK_TIMEOUT_S = 330

#: How long the hook itself waits on the socket: between the two.
HOOK_SOCKET_WAIT_S = HOOK_TIMEOUT_S - 10

#: The socket action the hook speaks. `antigravity_hook.ACTION` is the same
#: string.
GATE_ACTION = "tool_gate"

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

#: The ONLY usage fields carried into a `done` event: the five `agy` reports
#: in `result.usage` and on each step. An allowlist rather than a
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

#: The MCP permission `agy` asks for before it calls one of PointillViz's
#: tools, as a rule of its own settings. `mcp(server)` alone does not match a
#: tool; the rule names each one.
MCP_PERMISSION = "mcp(" + MCP_SERVER_NAME + "/{})"

#: How `agy` names one of PointillViz's tools when the tool is registered
#: with the model directly (`eager` in the MCP configuration): in the stream
#: and in the hook alike.
EAGER_PREFIX = "mcp_" + MCP_SERVER_NAME + "_"

#: `agy`'s own tools, as its stream and its hook name them and as an agent's
#: frontmatter does, grouped by the tool of `agent_policy` each one is
#: decided as. See `policy_call`.
_READS = ("read_file", "view_file")
_LISTS = ("list_dir", "find_by_name")
_SEARCHES = ("grep_search",)
_WRITES = ("write_file", "write_to_file")
_EDITS = ("edit_file", "replace_file_content", "multi_replace_file_content",
          "sed_file")
_COMMANDS = ("run_command",)
#: Reads of a command the session already started: its output, its state.
_COMMAND_READS = ("command_status",)
_TASK_READS = ("status", "list", "output", "read", "wait", "get")

#: Where each of those tools carries the one argument its decision turns on.
#: Several spellings, because the stream, the hook and the two generations of
#: tool names do not share one.
_PATH_KEYS = ("Path", "TargetFile", "AbsolutePath", "FilePath", "File",
              "path", "file_path", "target_file")
_DIR_KEYS = ("DirectoryPath", "SearchDirectory", "SearchPath", "Path", "path")
_COMMAND_KEYS = ("CommandLine", "Command", "command")
_URL_KEYS = ("Url", "URL", "url")
_QUERY_KEYS = ("query", "Query")

#: The tools of `agent_policy` that `policy_call` can name one of `agy`'s own
#: tools as. Their one telling argument is shown in the drawer.
_POLICY_TOOLS = ("Read", "Glob", "Grep", "Write", "Edit", "Bash", "WebFetch",
                 "WebSearch")

#: What the drawer says was read when the model looks at a command the
#: session already started, which has no path of its own.
_RUNNING_COMMAND = "(the output of a running command)"

#: Arguments `agy` adds to a call for its own display or scheduling. They say
#: nothing about what the call does, so they are left out of the record.
_AGY_OWN_ARGS = ("toolSummary", "WaitMsBeforeAsync")


def _first(args: dict, keys) -> str:
    """The first of `keys` that `args` holds as a non-empty string."""
    for key in keys:
        value = args.get(key)
        if isinstance(value, str) and value:
            return value
    return ""


def policy_call(name, args) -> tuple:
    """One of `agy`'s tool calls, as `agent_policy` names it: `(tool, args)`.

    The gate decides on this pair and the drawer shows it, so both read a call
    the same way, and the same way as on Claude and Codex: a shell command is
    `Bash` with a `command`, a file write is `Write` with a `file_path` (which
    is what lets the policy allow one inside the run directory and ask about
    one outside it), a page fetch is `WebFetch` with a `url`.

    PointillViz's own tools get their `mcp__pointillviz__` prefix whichever of
    `agy`'s two spellings carried them: `mcp_pointillviz_<tool>`, or the
    generic `call_mcp_tool` with the server and the tool as arguments.

    ANYTHING ELSE KEEPS ITS OWN NAME. The policy knows no such tool, so its
    answer is "ask": a tool this table has not been taught is put in front of
    the person and is never allowed by resemblance. Inventing the prefix for a
    tool that is not ours would allow a stranger.
    """
    name = str(name or "")
    args = args if isinstance(args, dict) else {}
    if name.startswith("mcp__"):
        _, server, tool = (name.split("__", 2) + ["", ""])[:3]
        # A name with a half missing is nobody's tool: spelled so that the
        # policy's prefix cannot match it.
        return (_mcp_name(server, tool) or name.strip("_").replace("__", "/"),
                _tool_args(args))
    if name.startswith(EAGER_PREFIX):
        return (_mcp_name(MCP_SERVER_NAME, name[len(EAGER_PREFIX):]) or name,
                _tool_args(args))
    if name == "call_mcp_tool":
        inner = args.get("Arguments")
        if isinstance(inner, str):
            try:
                inner = json.loads(inner)
            except ValueError:
                inner = None
        return (_mcp_name(str(args.get("ServerName") or ""),
                          str(args.get("ToolName") or "")) or name,
                _tool_args(inner if isinstance(inner, dict) else {}))
    for sep in ("/", "__"):
        if sep in name:
            server, _, tool = name.partition(sep)
            return _mcp_name(server, tool) or name, _tool_args(args)
    if name in ENABLED_TOOLS:
        return QUALIFIED.format(name), _tool_args(args)
    if name in _READS:
        return "Read", {"file_path": _first(args, _PATH_KEYS)}
    if name in _LISTS:
        return "Glob", {"path": _first(args, _DIR_KEYS),
                        "pattern": _first(args, ("Pattern", "pattern"))}
    if name in _SEARCHES:
        return "Grep", {"pattern": _first(args, _QUERY_KEYS + ("Pattern", "pattern")),
                        "path": _first(args, _DIR_KEYS)}
    if name in _WRITES:
        return "Write", {"file_path": _first(args, _PATH_KEYS)}
    if name in _EDITS:
        return "Edit", {"file_path": _first(args, _PATH_KEYS)}
    if name in _COMMANDS:
        return "Bash", {"command": _first(args, _COMMAND_KEYS)}
    if name in _COMMAND_READS:
        return "Read", {"path": _RUNNING_COMMAND}
    if name == "manage_task":
        action = str(args.get("Action") or "").strip().lower()
        if action in _TASK_READS:
            return "Read", {"path": _RUNNING_COMMAND}
        return "Bash", {"command": f"(task {action or 'action'}) "
                                   f"{args.get('TaskId') or ''}".strip()}
    if name == "send_command_input":
        return "Bash", {"command": "(input to a running command) "
                                   + _first(args, ("Input", "input", "Text"))}
    if name == "read_url_content":
        return "WebFetch", {"url": _first(args, _URL_KEYS)}
    if name == "search_web":
        return "WebSearch", {"query": _first(args, _QUERY_KEYS)}
    return name, _tool_args(args)


def _tool_args(args: dict) -> dict:
    """A call's arguments without the ones `agy` added for itself."""
    return {k: v for k, v in args.items() if k not in _AGY_OWN_ARGS}


def _mcp_name(server: str, tool: str) -> str:
    """An MCP tool's name for the policy, or "" when either half is missing.

    Only a tool PointillViz's own server offers gets the prefix the policy
    allows by. Any other server's tool, and any tool of ours that is not on
    `ENABLED_TOOLS`, is spelled `server/tool`, which the policy asks about.
    """
    if not server or not tool:
        return ""
    if server == MCP_SERVER_NAME and tool in ENABLED_TOOLS:
        return QUALIFIED.format(tool)
    return f"{server}/{tool}"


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


#: A conversation id as `agy` writes one. Checked before one is put on a
#: command line.
_CONVERSATION_ID = re.compile(
    r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")

#: What `agy` prints when it refuses the model and effort it was started with.
_BAD_MODEL = re.compile(r"(?i)invalid model selection|conflicts with --effort|"
                        r"unknown model|model .{0,80}not (found|available)")

#: What `agy models` prints on stderr when nobody is signed in. Matched on the
#: two words that carry the meaning, so a reworded sentence around them still
#: reads the same.
_SIGNED_OUT = re.compile(r"(?i)\bsign\s*in\b|\bauthentication required\b")


def _model_lines(text) -> list:
    """`agy models`' stdout as `[(id, label)]`: one `id<TAB>label` per line.

    A line that is not that shape, or whose id is not one `model_settings`
    would accept on a command line, is skipped: the list is the vendor's text
    and only what reads as a model becomes one.
    """
    out, seen = [], set()
    for line in str(text or "").splitlines():
        mid, tab, label = line.strip().partition("\t")
        mid, label = mid.strip(), label.strip()
        if not tab or not mid or mid in seen:
            continue
        if not providers._MODEL_ID.fullmatch(mid):
            continue
        seen.add(mid)
        out.append((mid, label[:120] or mid))
    return out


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
    """One `agy` subprocess in stream mode, as "write one object, read many".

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

        From `agy --help`: `--input-format stream-json` "reads one NDJSON
        message per line from stdin and runs a turn for each".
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

        `agy` exits when its stdin closes. That is tried first and given a
        bounded wait. THEN the group is checked SEPARATELY: a clean exit of
        the direct child proves nothing about what it spawned, and the
        vendor's own CHANGELOG records descendants surviving a stop that
        reported success. So SIGTERM and SIGKILL go to the captured pgid
        regardless of the parent's fate.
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
#: viewer-control tool family (camera, tabs, paint, sections, selection); on
#: Autopilot's Ask the server raises the approval bar itself and the call
#: waits for it. `tool_gate` is the pre-tool hook's question, "may this call
#: run?", answered by the session's gate (see `_UdsLoopbackServer._decide`).
UDS_ALLOWED_ACTIONS = ("run_plugin", "publish_panel", "viewer_action",
                       GATE_ACTION)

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

#: At most this many `tool_gate` questions waiting at once. They are counted
#: apart from the dispatch slots above: a question can wait minutes for a
#: person, and the tools that person is being asked about must not find the
#: channel full of questions.
UDS_MAX_GATES = 16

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

    THE APPROVAL GATE IS ASKED HERE TOO. `agy`'s pre-tool hook connects with
    the action `tool_gate`, and `_decide` puts the call to the session's own
    gate (`Session.request_tool_use`, handed to the constructor). That action
    executes nothing in this process, so it neither takes a dispatch slot nor
    binds a request id.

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

    def __init__(self, port, gate=None):
        self._port = port
        #: The session's gate, `Session.request_tool_use`: a coroutine function
        #: `(tool, args, provider_request_id=None) -> (allowed, message)`.
        #: Awaited on this server's own loop, which is the session's.
        self._gate = gate
        self._gates = None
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
        self._gates = asyncio.Semaphore(UDS_MAX_GATES)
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
            if action == GATE_ACTION:
                # A question, not an execution: it starts nothing here, so it
                # takes no dispatch slot and has no request id to bind.
                await self._respond(writer, ok=True,
                                    result=await self._decide(req))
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

    async def _decide(self, req) -> dict:
        """The pre-tool hook's question: may this call of `agy`'s run?

        `{"allowed": bool, "message": str}`, from the session's own gate.
        `policy_call` names the call the way the policy does; the gate then
        applies the policy and, on "ask", raises the approval bar and waits
        for the person, for as long as its own clock allows.

        WHO MAY ASK. Any process of this session's `agy` family can connect
        here and ask, a shell command the model started among them. An answer
        gives such a process nothing: `agy` acts only on what ITS hook prints,
        and a command that is already running needed no permission to ask for
        one. The most a stray question does is raise an approval bar.

        EVERY FAILURE IS A REFUSAL: no gate, a closed runtime, too many
        questions at once, a gate that raises.
        """
        if self._gate is None or self._gates is None:
            return {"allowed": False,
                    "message": "This session has no way to approve a tool call."}
        tool, args = policy_call(req.get("tool"), req.get("args"))
        if not tool:
            return {"allowed": False, "message": "The tool call named no tool."}
        step = req.get("step")
        hint = f"step-{step}" if isinstance(step, int) and not isinstance(step, bool) else None
        try:
            await asyncio.wait_for(self._gates.acquire(), UDS_QUEUE_TIMEOUT_S)
        except asyncio.TimeoutError:
            return {"allowed": False,
                    "message": "Too many tool calls are waiting for approval."}
        try:
            if self._closed:
                return {"allowed": False,
                        "message": "The assistant process was closed."}
            allowed, message = await self._gate(tool, args,
                                                provider_request_id=hint)
        except asyncio.CancelledError:
            raise
        except Exception:                                       # noqa: BLE001
            return {"allowed": False,
                    "message": "PointillViz could not decide on this tool call."}
        finally:
            self._gates.release()
        return {"allowed": bool(allowed), "message": str(message or "")}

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
            # `can_ask=True` whatever the request says: on Autopilot's Ask the
            # server raises the approval bar and this call waits for the
            # answer, as Codex's HTTP route does. The peer does not get to
            # choose. `apply_viewer_action_from_tool` never raises for a
            # policy refusal (Off, or a declined Ask); it returns
            # `{"applied": False, "error": "..."}` like any other outcome, so
            # the model sees why rather than a bare transport failure.
            return agent.apply_viewer_action_from_tool(
                session_id, token, str(req.get("tool") or ""),
                req.get("args"), request_id, can_ask=True)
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
    """One `agy` process in stream mode, wrapped as an `AgentRuntime`."""

    # A `user` event carries text only, so the screenshot attached to a
    # message is not sent as an image: `send` names the file, which is already
    # in the session's run directory, and the model opens it with its own
    # file-reading tool, which shows it the picture.
    SUPPORTS_IMAGE_INPUT = True

    # ---- probing (read-only, non-interactive, bounded) ---------------------

    @classmethod
    def probe(cls) -> dict:
        """Is `agy` present, which version, and is anybody signed in?

        Read-only and bounded. Two commands, both with `_agy_env()`'s
        allowlisted environment and a closed stdin, so neither can wait for
        input and neither is handed anything this process happens to hold:

          agy --version   exits at once and consults no credential
          agy models      lists the account's models when somebody is signed
                          in; signed out, it prints one line saying so and
                          exits non-zero. It opens no browser and prints no
                          sign-in link, which is what makes it a status check.
                          (`agy -p` with a slash command is NOT one: signed
                          out, it prints a sign-in link and waits.)

        `agy models` asks the vendor's servers, so it can fail for reasons
        that say nothing about the sign-in: no network, a timeout. Only its
        two clear answers are reported as a state. Anything else is `unknown`
        with `AUTH_UNDETERMINABLE`, which leaves the runtime selectable: a
        signed-in user must not be locked out because a status check could
        not be completed.
        """
        exe = find_cli()
        if not exe:
            return {"available": False, "failure": providers.NOT_INSTALLED,
                    "reason": ("The Antigravity CLI (`agy`) was not found. "
                               "Install it, or point " + AGY_ENV + " at it."),
                    "auth": {"state": providers.AUTH_UNKNOWN}}
        try:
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
        signed_in = cls._signed_in(exe)
        auth = {
            "mode_label": "",
            "label": "",
            "hint": "agy",
            "cli": exe,
        }
        if signed_in is True:
            # HOW somebody is signed in (which account, which plan) is not
            # something `agy models` says, and nothing here guesses it.
            auth.update(state=providers.AUTH_YES, mode=providers.MODE_UNKNOWN,
                        sign_in=False)
        elif signed_in is False:
            auth.update(state=providers.AUTH_NO, mode=providers.MODE_NONE,
                        sign_in=True)
        else:
            auth.update({
                "state": providers.AUTH_UNKNOWN,
                # DECLARED, not inferred: the one read-only question this
                # interface offers went unanswered. Without this flag the
                # honest answer (`unknown`) would render as `logged_out` and
                # lock a signed-in user out of a CLI that works.
                providers.AUTH_UNDETERMINABLE: True,
                "mode": providers.MODE_UNKNOWN,
                "reason": ("PointillViz could not read this CLI's sign-in "
                           "state: `agy models` did not answer. If you are "
                           "signed in, this runtime works; if not, starting "
                           "it says so."),
                # Offered without blocking the panel: nothing here can tell
                # whether it is needed.
                "sign_in": True,
            })
        return {
            "available": True,
            "failure": None,
            "reason": "",
            "version": f"agy {version}" if version else "agy",
            "auth": auth,
        }

    @classmethod
    def _signed_in(cls, exe):
        """True, False, or None when `agy models` gave neither clear answer."""
        try:
            proc = subprocess.run([exe, "models"], capture_output=True,
                                  text=True, timeout=AUTH_CHECK_TIMEOUT_S,
                                  env=cls._agy_env(),
                                  stdin=subprocess.DEVNULL)
        except (OSError, subprocess.SubprocessError):
            return None
        if proc.returncode == 0 and _model_lines(proc.stdout):
            return True
        if proc.returncode != 0 and _SIGNED_OUT.search(proc.stderr or ""):
            return False
        return None

    #: `agy` has no sign-in subcommand. Any `agy` signs in when nobody is, and
    #: it is given a terminal for it. See agent_login.
    LOGIN_NEEDS_TERMINAL = True

    @classmethod
    def login_argv(cls):
        """The command the card's button starts, or None when there is no CLI.

        Plain `agy`, signed out, opens a menu and waits for a key, and this app
        never writes to a sign-in command. Given a prompt (`-p`) it prints the
        sign-in link at once and waits, for about a minute, for the browser to
        finish. The prompt is `/model`, which `agy` answers by itself: no
        conversation is started and nothing is spent. When the minute passes
        the command ends, the card says so, and the button starts it again.
        """
        exe = find_cli()
        return [exe, "-p", "/model"] if exe else None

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
        """Antigravity's model catalog, as `agy` itself lists it.

        Two reads, each bounded, with `_agy_env()`'s allowlist and a closed
        stdin, and neither starts a conversation or spends quota:

          agy models                               every model, one
                                                   `id<TAB>label` per line
          agy -p /effort --output-format json      the thinking efforts of the
                                                   model `agy` runs when none
                                                   is named

        A MODEL'S EFFORT IS PART OF ITS ID here (`…-low`, `…-high` are two
        entries of the list), and `agy` refuses `--model` together with an
        `--effort` that differs from it. So every listed model has an EMPTY
        `efforts`: choosing it leaves nothing to set, and `model_settings`
        refuses the pair before a session exists. `--effort` by itself is
        valid: it moves the default model to that level. The runtime-wide
        `efforts` is therefore the default model's own list, which is what the
        panel offers while no model is chosen, and no entry is marked
        `is_default`, which would hide that list behind an entry that has
        none.

        The second read happens only after the first has shown that somebody
        is signed in: signed out, `agy -p` prints a sign-in link and waits. A
        failure of it leaves `efforts` empty, the effort control disabled and
        the model list usable.
        """
        exe = find_cli()
        if not exe:
            raise RuntimeError("The Antigravity CLI (`agy`) was not found.")
        code, out, err = await cls._run_bounded([exe, "models"], MODELS_TIMEOUT_S)
        entries = _model_lines(out) if code == 0 else []
        if not entries:
            if _SIGNED_OUT.search(err or ""):
                raise RuntimeError("Sign in to Antigravity to list its models.")
            raise RuntimeError("`agy models` listed no model.")
        models = [{"id": mid, "label": label, "description": "",
                   "efforts": [], "default_effort": None, "is_default": False}
                  for mid, label in entries]
        efforts = []
        try:
            code, out, _ = await cls._run_bounded(
                [exe, "-p", "/effort", "--output-format", "json"],
                MODELS_TIMEOUT_S)
            data = (json.loads(out).get("command") or {}).get("data") if code == 0 else None
            if isinstance(data, dict) and data.get("adjustable"):
                efforts = [e for e in (data.get("available") or [])
                           if isinstance(e, str) and e in providers.EFFORTS]
        except (OSError, ValueError, AttributeError, asyncio.TimeoutError):
            efforts = []
        return {"models": models, "efforts": efforts}

    @classmethod
    async def _run_bounded(cls, argv, timeout):
        """`(returncode, stdout, stderr)` of one short `agy` command.

        Started in its own session and killed as a group when it outlives
        `timeout`, so a command that waits for a sign-in cannot outlive the
        read that started it. Raises `asyncio.TimeoutError` then.
        """
        proc = await asyncio.create_subprocess_exec(
            *argv, env=cls._agy_env(), stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
            start_new_session=True)
        try:
            out, err = await asyncio.wait_for(proc.communicate(), timeout)
        except (asyncio.TimeoutError, asyncio.CancelledError):
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError, OSError):
                pass
            try:
                await asyncio.wait_for(proc.wait(), 5)
            except Exception:                                   # noqa: BLE001
                pass
            raise
        return (proc.returncode, out.decode("utf-8", "replace"),
                err.decode("utf-8", "replace"))

    # ---- lifecycle ---------------------------------------------------------

    def __init__(self, port, config, request_tool_use, transport_factory=None):
        self._port = port
        self._config = config
        #: The session's gate. This runtime never calls it from the stream:
        #: it hands it to `_UdsLoopbackServer`, where `agy`'s pre-tool hook
        #: asks it about every tool call before the call runs.
        self._request_tool_use = request_tool_use
        self._transport_factory = transport_factory
        self._t = None
        self._version = ""
        self._conversation_id = None
        #: True once `connect()` has reopened `config.resume_id`.
        self.resumed = False
        #: A turn was sent and its `result` has not arrived. Read by
        #: `should_discard_after_interrupt`.
        self._in_turn = False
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
        """One line for the record: the CLI's version and how it is wired.

        The session emits this as a `policy` status, which the panel renders as
        a visible note, so a reader of the notebook months from now can see
        which version answered and which model was asked for. A process that
        reopened the notebook's conversation says its version alone: the rest
        is already in the record, from the process that began it.
        """
        parts = [self._version or "agy"]
        if not self.resumed:
            parts.extend(self._notes)
        return " · ".join(p for p in parts if p)

    def diagnostics(self):
        return {} if self._t is None else self._t.diagnostics()

    def should_discard_after_interrupt(self) -> bool:
        """Is a turn in flight right now?

        Asked by `agent.Session.interrupt` BEFORE it stops the turn. The
        protocol has no cancel message, so a turn is stopped with a signal to
        the process group, and `agy` then reports the turn as interrupted and
        takes no further one: a message written to it afterwards is never
        answered. The process a Stop reached is therefore spent, whether it
        was writing prose or running a command, and the session throws it
        away; the next message starts a new one that reopens the conversation
        (`--conversation`).

        Between turns nothing is signalled, so there is nothing to discard.

        A grace that EXPIRED is the same answer for a stronger reason: the CLI
        was asked to stop and said nothing at all.
        """
        return self._in_turn or self._grace_expired

    # ---- the run-scoped workspace -----------------------------------------

    def _write_workspace(self):
        """PointillViz's own agent, its hook and its MCP config, inside the
        run directory.

        NOTHING under `~/.gemini` is read or written. The user's global
        Antigravity configuration — their MCP servers, agents, rules, plugins
        and permission policy — belongs to their terminal work, and applying it
        to an in-app assistant would make this session's behaviour depend on
        files nobody expects to be read here. `inheritCustomizations: false`
        says the same thing to the CLI.

        `agy` reads `<workspace>/.agents/agents/<name>/agent.md` and
        `<workspace>/.agents/mcp_config.json` because the run directory is its
        working directory, and the hook file because the agent names it.
        Failing to write them is fatal here — a session that silently ran
        without its tools would look like a model that refuses to work.
        """
        run_dir = self._port.run_dir
        agents_dir = os.path.join(run_dir, ".agents", "agents", AGENT_NAME)
        try:
            os.makedirs(agents_dir, exist_ok=True)
            with open(os.path.join(agents_dir, "agent.md"), "w",
                      encoding="utf-8") as fh:
                fh.write(self._agent_md())
            with open(os.path.join(agents_dir, HOOKS_FILE), "w",
                      encoding="utf-8") as fh:
                json.dump(self._hooks_config(), fh, indent=2)
            with open(os.path.join(run_dir, ".agents", "mcp_config.json"), "w",
                      encoding="utf-8") as fh:
                json.dump(self._mcp_config(), fh, indent=2)
        except OSError as exc:
            raise AntigravityProtocolError(
                f"could not write the run-scoped Antigravity workspace: {exc}")
        self._notes = [LOOPBACK_NOTE]
        if self._config.model or self._config.effort:
            # Into the record, in the one place a reader of it will look: the
            # `policy` status line every session emits from `describe()`.
            self._notes.append(", ".join(x for x in (
                f"model={self._config.model}" if self._config.model else "",
                f"effort={self._config.effort}" if self._config.effort else "",
            ) if x))

    def _agent_md(self) -> str:
        """The custom agent: YAML frontmatter, then the system prompt.

        The markdown body becomes the agent's system prompt, delimited by an
        H1. The frontmatter is what makes the agent usable and what makes it
        ask:

          tools                    `agy`'s own tools the agent may call (see
                                   `AGENT_TOOLS`). PointillViz's tools come
                                   from the MCP configuration, not from here.
          commandExecutionPolicy   `off`: a shell command is neither run in
                                   `agy`'s terminal sandbox nor passed by its
                                   own reviewer. It runs when the hook says so
                                   and not otherwise.
          hooks                    the file holding the pre-tool hook.
          inheritCustomizations    `false`: none of the user's own skills,
                                   rules, plugins, subagents, hooks or MCP
                                   servers are part of this session.
        """
        tools = "".join(f"  - {name}\n" for name in AGENT_TOOLS)
        return (
            "---\n"
            f"name: {AGENT_NAME}\n"
            "description: PointillViz in-application analysis assistant.\n"
            "subagent: false\n"
            "inheritCustomizations: false\n"
            "tools:\n" + tools +
            "commandExecutionPolicy: off\n"
            "hooks:\n"
            f"  - {HOOKS_FILE}\n"
            "---\n"
            "\n"
            "# PointillViz\n"
            "\n"
            + self._config.system_prompt.strip() + "\n"
            + PROMPT_APPENDIX
        )

    def _hooks_config(self) -> dict:
        """The pre-tool hook: every tool call is put to PointillViz first.

        One hook, matching every tool (`*`). Its command is this app's own
        script, started with this server's interpreter in isolated mode, and
        told two things: the session's socket path and how long to wait on
        it. Neither is a secret, so the file can sit where the agent can read
        it. `agy` runs the command through a shell, so each part is quoted.

        `timeout` is `agy`'s limit on the hook: past it, the hook is killed
        and the call refused. See `HOOK_TIMEOUT_S`.
        """
        command = shlex.join([
            sys.executable, "-I", HOOK_SCRIPT,
            self._loopback.socket_path if self._loopback is not None else "",
            str(HOOK_SOCKET_WAIT_S)])
        return {AGENT_NAME: {"PreToolUse": [{
            "matcher": "*",
            "hooks": [{"type": "command", "command": command,
                       "timeout": HOOK_TIMEOUT_S}],
        }]}}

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
        equivalent — no `--mcp-config` flag, no environment indirection — so
        the config file is the only channel FOR ANYTHING, including a socket
        path, and a path needs no such protection to begin with.

        Two settings are about how `agy` uses the server:

          timeoutSeconds   -1, no limit on one call. `agy`'s default would end
                           a tool run, or an approval somebody is still
                           reading, after three minutes.
          tools/eager      each tool is registered with the model under its
                           own name and schema. Without it the model has to
                           look a tool's schema up in a file under the user's
                           Antigravity folder before every first call.
        """
        return {
            "mcpServers": {
                MCP_SERVER_NAME: {
                    "command": sys.executable,
                    "args": ["-m", "backend.agent_mcp_stdio"],
                    "cwd": self._port.run_dir,
                    "env": self._mcp_env(),
                    "timeoutSeconds": -1,
                    "tools": {name: {"eager": True} for name in ENABLED_TOOLS},
                }
            }
        }

    @staticmethod
    def _session_settings() -> dict:
        """`agy`'s permission settings for this one process (`--settings`).

        They override the user's own for the life of the process and are
        written nowhere, so a person's terminal sessions keep whatever they
        chose.

          agentMode ""                 the default mode. The mode in which a
                                       second model reviews each call on the
                                       user's behalf would put a decision this
                                       app owes the user in somebody else's
                                       hands, and make it differ run to run.
          toolPermission               `request-review`: `agy` approves
                                       nothing by itself. A call runs because
                                       the hook approved it.
          enableTerminalSandbox false  commands run as the person, as they do
                                       on the other runtimes, once the gate
                                       has passed them.
          permissions.allow            PointillViz's own tools, one rule each.
                                       `agy` asks for an MCP permission that
                                       nobody is there to grant; the rule
                                       grants it, and the hook still decides.
        """
        return {
            "agentMode": "",
            "toolPermission": "request-review",
            "enableTerminalSandbox": False,
            "permissions": {"allow": [MCP_PERMISSION.format(name)
                                      for name in ENABLED_TOOLS]},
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

    def _argv(self, exe, resume=None):
        """The multi-turn invocation, from the binary's own `--help`:

          --input-format        stream-json reads one NDJSON message per line
                                from stdin and runs a turn for each
          --output-format       stream-json; required by the input format
          --agent               agent for the current CLI session
          --settings            settings for this process only, as JSON
          --conversation        reopen a conversation by its id
          --add-dir             add a directory to the workspace (repeatable)

        NO `-p`. `--print` runs "a single prompt non-interactively"; the
        multi-turn form is `--input-format stream-json` on its own.

        `--model` AND `--effort`, WHEN SET. `agent_providers.model_settings`
        has already held the pair to the catalog `models()` returns, and
        checked the model as a SHAPE (no leading '-', no whitespace, no shell
        metacharacter); each is passed as a literal argv element, never
        through a shell.

        NEVER `--dangerously-skip-permissions`.
        """
        argv = [exe,
                "--input-format", "stream-json",
                "--output-format", "stream-json",
                "--agent", AGENT_NAME,
                "--settings", json.dumps(self._session_settings(),
                                         separators=(",", ":"))]
        if resume:
            argv += ["--conversation", resume]
        if self._config.model:
            argv += ["--model", self._config.model]
        if self._config.effort:
            argv += ["--effort", self._config.effort]
        for path in self._config.workspace_dirs:
            argv += ["--add-dir", path]
        return argv

    def _resume_id(self):
        """`config.resume_id` as `agy` spells a conversation id, or None.

        Raises when one is given that is not that shape: the session then
        starts a new conversation instead of handing `agy` an argument it did
        not write.
        """
        resume = self._config.resume_id
        if not resume:
            return None
        if not _CONVERSATION_ID.fullmatch(str(resume)):
            raise AntigravityProtocolError("not an Antigravity conversation id")
        return str(resume)

    async def connect(self):
        """Start `agy` for this session and wait until it has announced it.

        With `config.resume_id`, `agy` is asked to reopen that conversation
        (`--conversation`). It names the conversation it actually opened in
        `init`: the same id means it was reopened, and `resumed` says so. An id
        `agy` does not hold gets a new conversation under a new id, which is
        raised here as a failure, so the session starts one of its own and
        sends the notebook's record with it.
        """
        exe = find_cli()
        if exe is None and self._transport_factory is None:
            raise AntigravityProtocolError("the Antigravity CLI was not found")
        resume = self._resume_id()
        # THE LOOPBACK LISTENS BEFORE `agy` EXISTS, on purpose: its socket
        # path has to be inside the files `_write_workspace()` writes, and
        # those have to be on disk before `agy` is spawned to read them.
        # Every connection is refused until `bind_identity` runs below — an
        # unbound root is not a special case in `verify_peer`, it is just
        # another lookup that fails closed.
        self._loopback = _UdsLoopbackServer(self._port,
                                            gate=self._request_tool_use)
        await self._loopback.start()
        try:
            self._write_workspace()
            self._t = (self._transport_factory() if self._transport_factory
                      else NdjsonTransport(self._argv(exe, resume),
                                          cwd=self._port.run_dir,
                                          env=self._agy_env()))
            await self._t.start()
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
            if self._transport_factory is None:
                self._version = await self._read_version(exe)
            await self._await_init()
            if resume and self._conversation_id != resume:
                raise AntigravityProtocolError(
                    "Antigravity no longer holds this notebook's conversation")
            self.resumed = bool(resume)
        except BaseException:
            # `agent.Session.start()` has no cleanup path of its own for a
            # `connect()` that raises partway — true for every provider here,
            # not something this file can change — so a process or a listening
            # socket left behind by a failed connect would otherwise leak
            # silently. Closed here, inside the one method that opened them,
            # then the original failure is re-raised unchanged.
            try:
                await self.close()
            except Exception:                                   # noqa: BLE001
                pass
            raise

    @classmethod
    async def _read_version(cls, exe) -> str:
        """`agy <version>` for the record, or "" when it cannot be read."""
        try:
            code, out, err = await cls._run_bounded([exe, "--version"],
                                                    PROBE_TIMEOUT_S)
        except (OSError, asyncio.TimeoutError):
            return ""
        lines = (out or err or "").strip().splitlines()
        first = lines[0].strip()[:40] if lines and code == 0 else ""
        return f"agy {first}" if first else ""

    async def _await_init(self):
        """Read `agy`'s first message, `init`, or raise saying why none came.

        `init` arrives before any prompt is sent and carries the conversation
        id. A CLI that is signed out prints a sign-in link and waits; one
        given a model it does not have exits. Neither sends `init`, and
        neither may leave a session that looks ready and then never answers.

        The wait is polled, because the signed-out case is a process that
        stays alive: what it printed is looked at twice a second so the
        session is refused when the reason appears, not when the clock ends.
        """
        loop = asyncio.get_running_loop()
        deadline = loop.time() + CONNECT_TIMEOUT_S
        iterator = self._t.messages().__aiter__()
        pending = asyncio.ensure_future(iterator.__anext__())
        try:
            while True:
                left = deadline - loop.time()
                if left <= 0:
                    raise self._start_failure()
                done, _ = await asyncio.wait({pending}, timeout=min(left, 0.5))
                if not done:
                    if self._stderr_says(_SIGNED_OUT):
                        raise self._start_failure()
                    continue
                try:
                    msg = pending.result()
                except StopAsyncIteration:
                    raise self._start_failure()
                event = str(msg.get("event") or "")
                if event == "init":
                    init = msg.get("init") if isinstance(msg.get("init"), dict) else {}
                    cid = msg.get("conversation_id") or init.get("conversation_id")
                    if isinstance(cid, str) and cid:
                        self._conversation_id = cid
                    return
                if event == "result":
                    # A verdict before a session: `agy` refused to start one.
                    raise self._start_failure()
                pending = asyncio.ensure_future(iterator.__anext__())
        finally:
            pending.cancel()

    def _stderr_says(self, pattern) -> bool:
        """Does anything `agy` printed on stderr match `pattern`?

        The lines are tested and never quoted: what a vendor's CLI prints may
        hold a path, an account detail or a link, and none of it belongs in a
        message this app shows or records.
        """
        tail = getattr(self._t, "stderr_tail", None)
        if not callable(tail):
            return False
        try:
            return any(pattern.search(line) for line in tail())
        except Exception:                                       # noqa: BLE001
            return False

    def _start_failure(self) -> AntigravityProtocolError:
        """Why no session started, as one of three fixed sentences."""
        if self._stderr_says(_SIGNED_OUT):
            return AntigravityProtocolError(
                "Antigravity is not signed in. Use the Sign in button on its "
                "card, or run `agy` in a terminal, then try again.")
        if self._stderr_says(_BAD_MODEL):
            return AntigravityProtocolError(
                "Antigravity refused this model or thinking effort. Choose a "
                "model from its list by itself (a model's effort is part of "
                "its name here), or the runtime default with an effort.")
        return AntigravityProtocolError(
            "The Antigravity CLI did not start a session.")

    def conversation_id(self):
        """`agy`'s own id for the conversation this process holds."""
        return self._conversation_id

    async def send(self, prompt: str, image_path: str = None):
        """One user turn.

        Only `user` events are accepted on stdin, with `content` as text.
        `control_request`/`control_response` end the session, which is why
        this app's approval decisions never travel this way (see the module
        docstring's Approvals).

        `image_path`, when given, is a PNG already validated and written
        under this session's own run directory (see
        `backend.screenshot_validate` and `agent.Session.save_screenshot`).
        The event cannot carry it, so the message names the file and the
        model opens it with its own file-reading tool, which shows it the
        picture. The path is given relative to the run directory.
        """
        self._interrupted = False
        self._grace_expired = False
        self._interrupt_signal = None
        self._buf = []
        self._tool_steps = {}
        self._step_usage = {}
        self._active_tools = set()
        if image_path is not None:
            try:
                shown = os.path.relpath(image_path, self._port.run_dir)
            except ValueError:
                shown = image_path
            if shown.startswith(os.pardir):
                shown = image_path
            prompt = (f"[The screenshot attached to this message is the file "
                      f"{shown} in the run directory. Open it with your "
                      f"file-reading tool to see it.]\n\n{prompt}")
        await self._t.send_obj({"event": "user",
                                "message": {"content": prompt}})
        self._in_turn = True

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
        self._in_turn = False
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

    # ---- names and detail ---------------------------------------------------

    @staticmethod
    def _detail(name: str, tool_info: dict) -> str:
        """One drawer line for a tool call — never a raw payload.

        `tool_info.output` is NEVER read: it is the tool's whole result, it can
        be a file, a page or somebody's data, and events.jsonl is permanent.

        `tool_info.parameters` is treated by WHAT THE CALL IS, after
        `policy_call` has named it:

          OUR OWN `mcp__pointillviz__*`  values are shown. These schemas are
                                         defined in `agent_tools`, they carry
                                         dataset names, plugin names and panel
                                         kinds, and the drawer exists to say
                                         which of them ran on what.
          A TOOL THE POLICY KNOWS        the one argument that says what it
                                         did: the command line, the path, the
                                         address. `agent_policy.describe_call`
                                         picks it, as it does for the approval
                                         bar and on Claude and Codex, so the
                                         three records read alike.
          ANYTHING ELSE                  KEY NAMES ONLY. A tool this app has
                                         not been taught may carry anything in
                                         its arguments, so the drawer says
                                         which parameters existed and not what
                                         was in them.
        """
        params = (tool_info or {}).get("parameters")
        params = params if isinstance(params, dict) else {}
        tool, args = policy_call(name, params)
        if tool.startswith("mcp__" + MCP_SERVER_NAME + "__"):
            shown = []
            for key in sorted(args):
                value = args[key]
                if isinstance(value, (str, int, float)) and not isinstance(value, bool):
                    shown.append(f"{key}={str(value).replace(chr(10), ' ')}")
            return ", ".join(shown)[:DETAIL_CHARS]
        if tool in _POLICY_TOOLS:
            return describe_call(tool, {k: v for k, v in args.items() if v})[:DETAIL_CHARS]
        if not args:
            return ""
        names = ", ".join(sorted(str(k) for k in args)[:8])
        return f"({names})"[:DETAIL_CHARS]

    @staticmethod
    def _qualify(name: str, params=None) -> str:
        """A tool name as `agent_policy` spells it. See `policy_call`."""
        return policy_call(name, params)[0]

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

        1. `step_update.usage`, which is per step. Summed over the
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
            # risk a duplicate drawer row for one call.
            return []
        info = step.get("tool_info") if isinstance(step.get("tool_info"), dict) else {}
        # `agy`'s own name for the call, and the policy's: the record carries
        # the second, and the detail is worked out from the first.
        raw = str(info.get("name") or step.get("tool_name") or "")
        name = self._qualify(raw, info.get("parameters")) if raw else ""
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
        return [("tool", {"name": name, "detail": self._detail(raw, info)})]

    def _result_notes(self, result: dict, failed: bool):
        """What a `result` says beyond "done": why it failed, what was refused.

        `error` is `agy`'s own sentence for a turn that failed: no quota, a
        model that did not answer. It is shown, masked the way its stderr is
        and cut short, because a failed turn with no reason is a turn nobody
        can act on.

        `denied_actions` lists calls `agy`'s OWN permission mode refused. The
        hook approves or denies every call this session knows about, so an
        entry here is a call that never reached it, and the note says so
        rather than leaving a model that reports it "could not" do something.
        """
        notes = []
        error = result.get("error")
        if failed and isinstance(error, str) and error.strip():
            text = redact_stderr_line(" ".join(error.split()))[:DETAIL_CHARS]
            notes.append(("error", {"text": f"Antigravity: {text}"}))
        denied = result.get("denied_actions")
        if isinstance(denied, list) and denied:
            names = []
            for entry in denied:
                label = entry.get("display_name") or entry.get("action") \
                    if isinstance(entry, dict) else None
                if isinstance(label, str) and label and label not in names:
                    names.append(label[:60])
            notes.append(("status", {"state": "policy", "text": (
                "Antigravity's own permission mode refused "
                + (", ".join(names[:8]) or "a tool call")
                + " before PointillViz was asked about it.")}))
        return notes

    async def stream(self):
        """NDJSON messages as `(kind, fields)` until this turn ends.

        AT MOST ONE `done` leaves this generator per turn: it is produced by
        `result`, and the generator returns immediately afterwards. Two turns
        end without a `result`:

          A STOPPED turn whose process said nothing more gets its `done` here,
          marked interrupted, because a session whose pump simply stops is a
          session stuck at `running`.

          A turn whose PROCESS ENDED by itself gets none. That is raised as a
          `ConnectionError`, which `is_fatal` classifies: the session drops
          this runtime, says the process stopped, and starts a new one with
          the next message, which reopens the conversation. A `done` would
          leave the session holding a process that can take no further turn.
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
                self._in_turn = False
                self._active_tools = set()
                status = str(result.get("status") or "").upper()
                # STOPPED IS NOT FAILED. `_interrupted` is set only by this
                # runtime's own `interrupt()`, which the session reaches only
                # when the user pressed Stop. `agy` reports the turn it was
                # signalled out of as an ERROR whose reason is `interrupted`,
                # and that is read as what it is.
                interrupted = (self._interrupted
                               or status in ("INTERRUPTED", "CANCELED")
                               or str(result.get("finished_reason") or "").lower()
                               == "interrupted")
                failed = (not interrupted) and status not in ("SUCCESS", "")
                for pair in self._result_notes(result, failed):
                    yield pair
                done = {
                    "error": failed,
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
            # EOF, or the interrupt grace ran out, without a `result`.
            self._in_turn = False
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
            if not self._interrupted:
                raise ConnectionError("the Antigravity CLI stopped mid-turn")
            yield "done", {"error": False, "interrupted": True}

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

PointillViz's tools reach you through an MCP server named `pointillviz`, and
each is registered with you under its own name with the prefix
`mcp_pointillviz_`: `list_datasets` above is `mcp_pointillviz_list_datasets`,
`run_plugin` is `mcp_pointillviz_run_plugin`, and so on for every tool this
prompt names.

Write any analysis script into the run directory named above and run it from
there. A shell command does not start in that directory, so begin it with
`cd` to it. Read a figure back to check it came out before you publish it.
"""
