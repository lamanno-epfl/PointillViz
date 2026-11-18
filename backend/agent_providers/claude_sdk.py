"""Claude Code as an `AgentRuntime`.

Everything in this file is a fact about the Claude Agent SDK: how a client is
configured, what its messages look like, which of its errors a connection
cannot survive. Nothing in it is a fact about PointillViz's turns — that is
`agent.Session`, deliberately, because those are the parts that are hardest to
get right and there must be exactly one of them.

The translation is the point of the file. `receive_response()` yields SDK
message objects carrying typed blocks; the notebook reads events. So:

    AssistantMessage / TextBlock      -> ("text",     {"text": …})
    AssistantMessage / ThinkingBlock  -> ("thinking", {"text": …})
    AssistantMessage / ToolUseBlock   -> ("tool",     {"name": …, "detail": …})
    ResultMessage                     -> ("done",     {"error": …, …})

`publish_panel` is the one tool call that is NOT announced as a `tool` event:
it emits a `panel` of its own when it runs, and announcing it here would show
every published result twice — once as a line in the method drawer and once as
the result itself.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import uuid

from backend import agent_providers as providers

#: The checkout and the converted data. Computed here rather than received, so
#: that no caller can widen them by passing a longer list.
_HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(_HERE))

#: The SDK's 1 MB default is far too small HERE specifically, and the failure
#: is fatal rather than graceful: the model routinely Reads the PNG it just
#: produced to check the plot came out, and a 850 kB figure base64s to
#: ~1.13 MB, overflowing the frame reader and killing the session mid-turn
#: with CLIJSONDecodeError. Sized for several full-resolution figures in one
#: message; it is a ceiling on a buffer, not an allocation.
MAX_BUFFER_SIZE = 64 * 1024 * 1024

#: Announced by the SDK to the service. Not a secret and not read from the
#: environment — a constant, so nothing about the host leaks into it.
CLIENT_APP = "pointillviz/0.1.0"


#: Appended to PointillViz's own system prompt by this runtime, and by no
#: other. The shared prompt names the tools plainly — `publish_panel`,
#: `list_datasets` — because that is what they are called. How they are
#: ADDRESSED is a property of the runtime carrying them: the Claude Agent SDK
#: exposes an in-process MCP server under an `mcp__<server>__` prefix, and a
#: model that does not know the prefix spends turns discovering it. A runtime
#: that surfaces the same tools over stdio will say something else here.
PROMPT_APPENDIX = """
## Addressing these tools

PointillViz's tools reach you through an MCP server named `pointillviz`, so
each one is addressed with that prefix: `mcp__pointillviz__publish_panel`,
`mcp__pointillviz__list_datasets`, `mcp__pointillviz__describe_dataset`,
`mcp__pointillviz__describe_sections`, `mcp__pointillviz__list_plugins`,
`mcp__pointillviz__run_plugin`, `mcp__pointillviz__list_analyses`,
`mcp__pointillviz__read_analysis`.

You have a full shell. Write your analysis to a file in the run directory and
run it with the `Bash` tool; read the figure back with `Read` to check it came
out before you publish it.
"""

#: How long `claude auth status` may take before the probe gives up. Generous
#: for a local process, short enough that a browser waiting on the status route
#: is not left hanging by a wedged CLI.
PROBE_TIMEOUT_S = 8

#: What `claude auth status` reports in `authMethod`, mapped onto the neutral
#: modes in `backend.agent_providers`. Only values this app has actually seen
#: are listed; anything else becomes `unknown` rather than a guess, and the
#: vendor's own word travels beside it as `mode_label` for display. Nothing is
#: inferred from a token, a key's shape or a credential file — this is the
#: CLI's own answer about itself.
AUTH_METHODS = {
    "claude.ai": providers.MODE_SUBSCRIPTION,
}


class ClaudeSDKRuntime:
    """One `ClaudeSDKClient`, wrapped so a session need not know it is one."""

    # An explicit, verified-before-claimed capability flag (see
    # backend/agent_providers/__init__.py's interface docstring and
    # backend/agent.py::Session.send, which checks this before ever passing
    # an image). True only once a real turn has shown the SDK's
    # streaming-input image content block reaching the model — never on the
    # strength of reading the SDK's source alone.
    SUPPORTS_IMAGE_INPUT = True

    # ---- probing (read-only, non-interactive, bounded) ---------------------

    @classmethod
    def probe(cls) -> dict:
        """Could this runtime run, and is anybody signed in?

        Changes nothing, ever. `claude auth status` prints JSON —
        {loggedIn, authMethod, subscriptionType, email, …} — which is the whole
        reason the browser can render a truthful login card without this app
        knowing anything about OAuth. We deliberately do NOT implement a login
        flow: it belongs to the CLI, and reimplementing it in a web page would
        be both fragile and a phishing shape. The card's button only starts the
        CLI's own command (backend/agent_login.py). PointillViz never asks for,
        receives or stores a password, a token or any other credential.

        `stdin` is closed rather than inherited, so no prompt this command
        might ever grow can park the HTTP thread that called it.
        """
        try:
            import claude_agent_sdk                              # noqa: F401
        except ImportError as exc:
            # Under pixi (`pixi run` sets PIXI_PROJECT_ROOT) this Python is the
            # project's environment, which has no pip: a pip on PATH would put
            # the package where this server never looks.
            install = ("pixi add --pypi claude-agent-sdk" if os.environ.get("PIXI_PROJECT_ROOT")
                       else "pip install claude-agent-sdk")
            return {"available": False, "failure": providers.NOT_INSTALLED,
                    "reason": (f"claude-agent-sdk is not installed ({exc}). "
                               f"Install it with:  {install}"),
                    "auth": {"state": providers.AUTH_UNKNOWN}}

        exe = shutil.which("claude") or cls._bundled_cli()
        if not exe:
            return {"available": True, "reason": "",
                    "auth": {"state": providers.AUTH_NO,
                             "mode": providers.MODE_NONE,
                             "reason": "The Claude Code CLI was not found on PATH.",
                             "hint": "claude auth login"}}
        try:
            proc = subprocess.run([exe, "auth", "status"], capture_output=True,
                                  text=True, timeout=PROBE_TIMEOUT_S,
                                  stdin=subprocess.DEVNULL)
        except (OSError, subprocess.SubprocessError) as exc:
            # The runtime IS installed; asking it went wrong. That is a Retry,
            # not an install command, and the two are told apart by this field
            # rather than by the wording below.
            return {"available": False, "failure": providers.PROBE_FAILED,
                    "reason": f"Could not run `claude auth status`: {exc}",
                    "auth": {"state": providers.AUTH_UNKNOWN}}
        try:
            data = json.loads(proc.stdout.strip() or "{}")
        except ValueError:
            return {"available": True, "reason": "",
                    "auth": {"state": providers.AUTH_UNKNOWN,
                             "reason": (proc.stderr or proc.stdout or "").strip()[:300]
                                       or "`claude auth status` returned no JSON.",
                             "hint": "claude auth login",
                             "sign_in": True}}
        plan = data.get("subscriptionType") or ""
        email = data.get("email") or ""
        method = data.get("authMethod") or ""
        signed_in = bool(data.get("loggedIn"))
        return {
            "available": True,
            "failure": None,
            "reason": "",
            "auth": {
                "state": providers.AUTH_YES if signed_in else providers.AUTH_NO,
                # Mapped, never guessed: an authMethod nobody here has seen
                # reports `unknown` and shows its own name instead.
                "mode": (AUTH_METHODS.get(method, providers.MODE_UNKNOWN)
                         if signed_in else providers.MODE_NONE),
                "mode_label": method,
                # One line for the panel to print. Assembled here because what
                # identifies an account differs per vendor; the panel prints it
                # and does not parse it.
                "label": " · ".join(x for x in (email, plan) if x) or method,
                "method": method,
                "plan": plan,
                "email": email,
                "hint": "claude auth login",
                # Whether the card can start the sign-in itself.
                "sign_in": not signed_in,
                "cli": exe,
            },
        }

    @classmethod
    def login_argv(cls):
        """The command the card's button starts, or None when there is no CLI."""
        exe = shutil.which("claude") or cls._bundled_cli()
        return [exe, "auth", "login"] if exe else None

    @staticmethod
    def _bundled_cli():
        """The CLI the SDK ships, when none is on PATH.

        A missing `claude` on PATH is not fatal — but it does mean
        `claude auth login` is not a command the user can type, which is the
        one instruction the gate has to give them.
        """
        try:
            import claude_agent_sdk
            path = os.path.join(os.path.dirname(claude_agent_sdk.__file__),
                                "_bundled", "claude")
            return path if os.path.isfile(path) else None
        except Exception:                                       # noqa: BLE001
            return None

    @classmethod
    async def models(cls):
        """The CLI's own model catalog, read without issuing a user query.

        The catalog is already in the control protocol's `initialize` reply —
        it is what the CLI's own `/model` picker is drawn from — so this asks
        for a connection and nothing else: a throwaway `cwd`, no tools, no MCP
        servers, no setting sources and no session persistence. No prompt is
        sent, so no inference is billed and nothing is written anywhere.

        Each entry the CLI sends is exactly `{value, displayName, description,
        supportsEffort?, supportedEffortLevels?, supportsAdaptiveThinking?,
        supportsFastMode?, supportsAutoMode?}`, where `value` is an ALIAS
        (`sonnet`, `opus`) or the literal string `default`. There is no
        version-resolved id in it, and one is not invented here — a notebook
        pinned to `claude-sonnet-4-6` gets there through the panel's *Other
        model…* field, which sends what the user typed.

        `supportedEffortLevels` is taken AS THE ANSWER where the CLI gives it.
        The tempting alternative — intersecting it with the `Literal` on
        `ClaudeAgentOptions.effort` — sounds safer and is worse: that Literal
        is a copy of the CLI's enum shipped inside a pip package, so a stale
        install would silently delete a level the CLI supports and accepts,
        and the panel would report the loss as a fact about the MODEL. Asking
        the runtime and then overruling it with a table is the exact thing the
        rest of this mechanism exists to avoid. The annotation is used only
        where the CLI declined to enumerate (`supportsEffort` with no list),
        which is the one case where a table is all there is.
        """
        import tempfile
        from dataclasses import fields
        from typing import get_args, get_type_hints
        from claude_agent_sdk import ClaudeAgentOptions, ClaudeSDKClient
        annotation = get_type_hints(ClaudeAgentOptions).get("effort")
        sdk_efforts = [v for part in get_args(annotation) for v in get_args(part)
                       if isinstance(v, str)]
        # Every option here is a scoping decision, and every one of them was
        # added to the SDK at some point. Filtered against the dataclass the
        # same way `connect()` guards `effort`: model discovery needs nothing
        # new from the SDK, so an older one must not lose the whole feature
        # over a keyword it has never heard of.
        names = {f.name for f in fields(ClaudeAgentOptions)}
        with tempfile.TemporaryDirectory(prefix="pointillviz-models-") as folder:
            wanted = (("cwd", folder), ("tools", []), ("setting_sources", []),
                      ("mcp_servers", {}),
                      ("extra_args", {"no-session-persistence": None}))
            client = ClaudeSDKClient(options=ClaudeAgentOptions(
                **{k: v for k, v in wanted if k in names}))
            try:
                await client.connect()
                info = await client.get_server_info() or {}
                entries, seen = [], set()
                for raw in info.get("models", []):
                    model = raw.get("value")
                    if not model or model in seen:
                        continue
                    seen.add(model)
                    levels = raw.get("supportedEffortLevels")
                    if levels is None:
                        levels = sdk_efforts if raw.get("supportsEffort") else []
                    entries.append({"id": model, "label": raw.get("displayName") or model,
                                    "description": raw.get("description") or "",
                                    "efforts": [e for e in levels if isinstance(e, str)],
                                    "default_effort": None,
                                    "is_default": model == "default"})
                # The runtime-wide vocabulary, for a model this catalog does
                # not list. Union of what the CLI actually reported, falling
                # back to the SDK's table only if it reported nothing at all.
                union = list(dict.fromkeys(e for m in entries for e in m["efforts"]))
                return {"models": entries, "efforts": union or sdk_efforts}
            finally:
                await client.disconnect()

    def __init__(self, port, config, request_tool_use):
        """
        `port`              a `backend.agent_tools.SessionPort` — `run_dir`
                            and `publish`, the same port the tools take.
        `config`            `agent_providers.RuntimeConfig`: the system prompt
                            and the directories this session may reach.
        `request_tool_use`  the session's provider-neutral gate,
                            `async (tool, args, provider_request_id) ->
                            (allowed, message)`. It applies the policy and, if
                            the answer is "ask", puts the call in front of the
                            user. This file only translates the verdict into
                            the SDK's result types.
        """
        self._port = port
        self._config = config
        self._request_tool_use = request_tool_use
        self._client = None
        #: The Claude CLI's session id for this conversation: chosen here for
        #: a new one (`session_id`), and the one reopened for a continued
        #: notebook (`resume`). The CLI keeps the conversation under its own
        #: config directory, keyed by the notebook's run directory (the cwd).
        self._conversation = None
        #: True once `connect()` has reopened `config.resume_id`.
        self.resumed = False

    def conversation_id(self):
        return self._conversation

    @staticmethod
    def _valid_id(value):
        """`value` as a canonical UUID string, or None. The CLI's session ids
        are UUIDs, and nothing else is ever handed to `--resume`."""
        try:
            return str(uuid.UUID(str(value)))
        except (ValueError, TypeError, AttributeError):
            return None

    def _saved(self, conversation: str) -> bool:
        """Does the CLI still hold this conversation for this notebook?

        Asked before `--resume` rather than learned from a CLI that exits
        during the handshake. An SDK without the reader is not a reason to
        refuse: the CLI is then asked directly, and `connect()` raises if it
        has no such conversation.
        """
        try:
            from claude_agent_sdk import get_session_messages
        except ImportError:
            return True
        try:
            return bool(get_session_messages(
                conversation, directory=self._port.run_dir, limit=1))
        except Exception:                                       # noqa: BLE001
            return False

    @classmethod
    def find_conversation(cls, run_dir: str):
        """The conversation the CLI holds for `run_dir`, for a notebook whose
        record names none. Only when there is exactly one: a directory with
        several (a runtime that was restarted mid-notebook) has no single
        conversation that holds the whole notebook, and the session's
        transcript carries it instead."""
        try:
            from claude_agent_sdk import list_sessions
            found = list_sessions(directory=run_dir, include_worktrees=False)
        except Exception:                                       # noqa: BLE001
            return None
        ids = {cls._valid_id(getattr(s, "session_id", None)) for s in found} - {None}
        return ids.pop() if len(ids) == 1 else None

    # ---- environment -------------------------------------------------------

    def _env(self):
        """The four variables the CLI subprocess needs, all computed.

        Explicitly NOT `os.environ`. The Assistant's own threat model says an
        agent with a shell can read whatever the server process can, so
        handing a runtime the process environment would hand every subprocess
        it spawns any API key that happens to be set. The SDK merges these
        over the inherited environment rather than replacing it, so the
        inherited environment itself is not narrowed here.
        """
        return {
            "POINTILLVIZ_RUN_DIR": self._port.run_dir,
            "PYTHONPATH": ROOT + os.pathsep + os.environ.get("PYTHONPATH", ""),
            "MPLBACKEND": "Agg",
            "CLAUDE_AGENT_SDK_CLIENT_APP": CLIENT_APP,
        }

    # ---- lifecycle ---------------------------------------------------------

    async def connect(self):
        from dataclasses import fields
        from claude_agent_sdk import ClaudeAgentOptions, ClaudeSDKClient
        from backend import agent_mcp_claude

        names = {f.name for f in fields(ClaudeAgentOptions)}
        choices = {}
        if self._config.model:
            choices["model"] = self._config.model
        if self._config.effort:
            if "effort" not in names:
                raise RuntimeError("Update claude-agent-sdk to choose a thinking effort.")
            choices["effort"] = self._config.effort
        # A continued notebook reopens its own conversation; a new one is given
        # its id up front, so the id is known before the first turn and kept
        # even if that turn fails. Raising here is how a reopen that cannot
        # happen is reported: the session then starts a new conversation.
        resume = self._valid_id(self._config.resume_id) if self._config.resume_id else None
        if self._config.resume_id:
            if not resume or "resume" not in names:
                raise RuntimeError("This Claude Code conversation cannot be reopened.")
            if not self._saved(resume):
                raise RuntimeError("Claude Code no longer holds this notebook's conversation.")
            choices["resume"] = resume
            self._conversation = resume
        elif "session_id" in names:
            self._conversation = str(uuid.uuid4())
            choices["session_id"] = self._conversation
        options = ClaudeAgentOptions(
            **choices,
            system_prompt={"type": "preset", "preset": "claude_code",
                           "append": self._config.system_prompt + PROMPT_APPENDIX},
            mcp_servers={"pointillviz": agent_mcp_claude.build_server(self._port)},
            # No `allowed_tools`. An entry there auto-approves the tool BEFORE
            # can_use_tool runs (the SDK warns about exactly this), which would
            # split the permission policy across two places that can disagree.
            # AUTO_ALLOW_PREFIXES covers the same MCP tools, in the callback,
            # where the rest of the policy already lives.
            can_use_tool=self._can_use_tool,
            permission_mode="default",
            cwd=self._port.run_dir,
            # The repo (so `from backend...` resolves and the model can read
            # plugin sources) and the data. Not the whole filesystem.
            add_dirs=list(self._config.workspace_dirs),
            env=self._env(),
            # setting_sources defaults to none, which is what we want: the
            # user's own CLAUDE.md and project settings are for their terminal
            # work, and silently applying them to an in-app assistant would
            # make its behaviour depend on files nobody expects to be read here.
            setting_sources=[],
            max_buffer_size=MAX_BUFFER_SIZE,
        )
        self._client = ClaudeSDKClient(options=options)
        await self._client.connect()
        self.resumed = resume is not None

    async def send(self, prompt: str, image_path: str = None):
        """`image_path`, when given, is a PNG already validated and written
        under this session's own run directory (see
        `backend.screenshot_validate` and `agent.Session.save_screenshot`) —
        never arbitrary bytes, never a path this runtime chose itself. Sent
        as an Anthropic Messages API image content block alongside the text,
        using the SDK's streaming-input form (`query()` accepts an async
        iterable of message dicts, not only a bare string) — the same shape
        `claude_agent_sdk.client.ClaudeSDKClient.query()` builds for a plain
        string prompt, with one more content block. Only reached at all when
        `Session.send` has already checked `SUPPORTS_IMAGE_INPUT`; this
        method does not gate on it itself, so a caller that ignores the flag
        gets a loud failure rather than a silently-dropped image.
        """
        if image_path is None:
            await self._client.query(prompt)
            return
        import base64

        async def _one_message():
            with open(image_path, "rb") as fh:
                b64 = base64.b64encode(fh.read()).decode("ascii")
            yield {
                "type": "user",
                "message": {"role": "user", "content": [
                    {"type": "text", "text": prompt},
                    {"type": "image", "source": {
                        "type": "base64", "media_type": "image/png", "data": b64}},
                ]},
                "parent_tool_use_id": None,
            }
        await self._client.query(_one_message())

    async def interrupt(self):
        await self._client.interrupt()

    async def close(self):
        if self._client is None:
            return
        try:
            await self._client.disconnect()
        except Exception:                                       # noqa: BLE001
            pass
        self._client = None

    def is_fatal(self, exc: BaseException) -> bool:
        """A transport-level failure the client cannot be reused after.

        A frame the reader could not decode, a subprocess that died: every
        later query fails the same way, so the session drops this runtime and
        the next message starts a fresh one. What that costs the user — the
        conversation history — is the session's to say, not this file's.
        """
        from claude_agent_sdk import ClaudeSDKError
        return isinstance(exc, ClaudeSDKError)

    # ---- the stream --------------------------------------------------------

    async def stream(self):
        """SDK messages as `(kind, fields)` until the turn ends."""
        from claude_agent_sdk import (AssistantMessage, ResultMessage, TextBlock,
                                      ThinkingBlock, ToolUseBlock)
        from backend.agent_policy import describe_call

        async for message in self._client.receive_response():
            if isinstance(message, AssistantMessage):
                for block in message.content:
                    if isinstance(block, TextBlock) and block.text.strip():
                        yield "text", {"text": block.text}
                    elif isinstance(block, ThinkingBlock):
                        yield "thinking", {"text": block.thinking}
                    elif isinstance(block, ToolUseBlock):
                        # publish_panel gets its own event when it runs, so
                        # announcing it here would show every result twice.
                        if block.name != "mcp__pointillviz__publish_panel":
                            # The FULL vendor name, not a display name: the
                            # session shortens it and asks the policy whether
                            # it is effectful, and the allow-list prefix is
                            # part of the name it asks about.
                            yield "tool", {
                                "name": block.name,
                                "detail": describe_call(block.name, block.input),
                            }
            elif isinstance(message, ResultMessage):
                # The CLI's own word on which conversation answered, kept for
                # the next reopen; it is the id given in `connect()` unless
                # the CLI chose another.
                answered = self._valid_id(getattr(message, "session_id", None))
                if answered:
                    self._conversation = answered
                yield "done", {
                    "error": bool(message.is_error),
                    "turns": message.num_turns,
                    "seconds": round((message.duration_ms or 0) / 1000, 1),
                    "cost_usd": message.total_cost_usd,
                }

    # ---- permissions -------------------------------------------------------

    async def _can_use_tool(self, name: str, args: dict, context):
        """The SDK's callback. Asks the session, translates the answer.

        `context.tool_use_id` is the PROVIDER's id for this call and is passed
        as a hint only: the session derives its own routing key from it, which
        is what the browser answers with. For Claude the two coincide in
        practice; keeping them named apart is what lets the Codex adapter
        address its reply back to an `itemId` that PointillViz never chose.
        """
        from claude_agent_sdk import PermissionResultAllow, PermissionResultDeny

        allowed, message = await self._request_tool_use(
            name, args, provider_request_id=getattr(context, "tool_use_id", None))
        if allowed:
            return PermissionResultAllow()
        return PermissionResultDeny(message=message)
