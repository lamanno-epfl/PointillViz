"""The same tools, over stdio, for a runtime that spawns its own servers.

`backend.agent_mcp_claude` hands the registry to the Claude SDK as an
in-process server. Codex does not work that way: its app-server starts MCP
servers itself, as child processes, and talks to them over stdio. So this
module is the second wrapper over `agent_tools.build_tools` — the second
ADAPTER, not the second copy. Nothing about a tool is decided here: not its
name, not its schema, not its order, not whether it is effectful.

    python -m backend.agent_mcp_stdio

Speaks the three MCP methods a client needs — `initialize`, `tools/list`,
`tools/call` — as newline-delimited JSON-RPC 2.0 on stdin/stdout.

## What this process is given, and nothing more

    POINTILLVIZ_RUN_DIR   the session's own directory, which is also the
                          containment root every path check resolves against
    PYTHONPATH            so `backend` imports
    MPLBACKEND            headless matplotlib

Three variables, named explicitly by the runtime that spawns it. No API key,
no OAuth token, no inherited process environment: this process runs the same
tools an agent can already reach, but it must not become the way a secret
reaches one. It reads no other variable, so anything a spawner leaks in
regardless is at least unused here.

## publish_panel without a channel back

The tool is always LISTED, because hiding it would make the model discover a
capability it then cannot use. When this process has no channel back to the
session — a loopback call to the running server, authenticated per session —
calling it fails with a message that says exactly why (`DisconnectedPort`). A
quiet success would be the worst of the three options: the model would believe
it had shown the user a result that nobody will ever see.
"""

from __future__ import annotations

import asyncio
import json
import os
import sys
import uuid

PROTOCOL_VERSION = "2024-11-05"
SERVER_NAME = "pointillviz"

#: The prefix under which these tools are addressed, and the name
#: `agent_policy` decides about. A tool is asked about by its QUALIFIED name,
#: because that prefix is what puts it on the allow list — `run_plugin` alone
#: is not a name the policy knows.
QUALIFIED = "mcp__" + SERVER_NAME + "__{}"
SERVER_VERSION = "0.1.0"

#: The only variables this process reads. Listed so the set is auditable
#: rather than discovered by grepping.
ENV_RUN_DIR = "POINTILLVIZ_RUN_DIR"
ENV_SESSION = "POINTILLVIZ_SESSION"
ENV_TOKEN = "POINTILLVIZ_PUBLISH_TOKEN"      # never logged, never echoed
ENV_URL = "POINTILLVIZ_INTERNAL_URL"
#: A filesystem PATH, not a credential — see `UdsLoopbackPort`. The provider
#: that uses this (Antigravity) has no channel to hand a token to this
#: process at all, so the socket path is the whole of what it gets, and the
#: server on the other end supplies the token itself, from its own memory,
#: after checking who actually connected.
ENV_UDS_SOCKET = "POINTILLVIZ_UDS_SOCKET"

#: A bound on the SERVER's answer, mirroring the request-side bound the
#: server itself enforces (`UDS_MAX_MESSAGE_BYTES` in `antigravity_cli.py`).
#: An unbounded read here would let a wedged or hostile peer at the OTHER
#: end of a loopback socket hang this process reading forever. A tool run's
#: result is the one answer it does not apply to: see `UdsLoopbackPort._call`.
UDS_MAX_RESPONSE_BYTES = 1024 * 1024

#: A publish must not hang a tool call behind a wedged server.
PUBLISH_TIMEOUT_S = 20

#: The margin a viewer action's wait gets on top of the server's own clocks,
#: for the round trip itself.
PLUGIN_HTTP_GRACE_S = 120

#: How long the client waits for a tool run: for as long as it runs. A run has
#: no time limit, and it is the server's, which ends it when the tool does or
#: when the session is stopped or closed (`Session.cancel_plugin_runs`). A
#: client that gave up sooner would report a failure for a run still going.
PLUGIN_RUN_WAIT_S = None


def _viewer_result(out, tool: str) -> dict:
    """The server's answer to one viewer action, as `Session.apply_viewer_action`
    gives it in process: `applied`, `error`, and `detail` when the browser
    reported one.

    `detail` is what several tools answer FROM: capture_view finds its picture
    by `detail.ref`, and the camera, section, paint and selection tools take
    their counts from it. A port that dropped it would leave capture_view with
    no picture to return.
    """
    if not isinstance(out, dict):
        raise RuntimeError(f"{tool} returned no result.")
    result = {"applied": bool(out.get("applied")), "error": out.get("error")}
    if isinstance(out.get("detail"), dict) and out["detail"]:
        result["detail"] = out["detail"]
    return result


class LoopbackPort:
    """The way back to the session, for a tool server in its own process.

    One HTTP call to the server that spawned this process, over loopback,
    carrying a bearer that belongs to exactly one session. Every failure —
    refused, unreachable, timed out, invalid — becomes a RuntimeError, which
    `publish_panel` turns into a tool error the model reads. There is no path
    through here that reports success without a panel id.

    The token is read from the environment once and never written anywhere:
    not into a message, not into an exception, not into a log.
    """

    def __init__(self, run_dir, session_id, token, url):
        self.run_dir = run_dir
        self._session = session_id
        self._token = token
        self._base = url.rstrip("/")
        self._url = self._base + "/api/agent/internal/publish"

    def _post(self, path: str, body: dict, timeout: float, what: str) -> dict:
        """One authenticated loopback call. Every failure becomes RuntimeError.

        The URL is deliberately absent from every message raised here: it is
        internal, and an error text becomes a tool result the model may repeat
        back into the transcript. So is the token, which is never interpolated
        into anything but the header.
        """
        import urllib.error
        import urllib.request
        req = urllib.request.Request(
            self._base + path, data=json.dumps(body).encode(), method="POST",
            headers={"Content-Type": "application/json",
                     "Authorization": f"Bearer {self._token}"})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read() or b"{}")
        except urllib.error.HTTPError as exc:
            detail = ""
            try:
                detail = json.loads(exc.read() or b"{}").get("error") or ""
            except Exception:                                   # noqa: BLE001
                pass
            raise RuntimeError(f"{what} ({exc.code}). {detail}".strip())
        except Exception as exc:                                # noqa: BLE001
            raise RuntimeError(
                f"{what} — the PointillViz server did not answer "
                f"({type(exc).__name__}).")

    def start_plugin(self, dataset_dir, plugin_id, params, subset=None,
                     section_filter=None, atlas_composition=None, request_id=""):
        """Ask the SERVER to run the tool, and wait for its result.

        The subprocess must be born in the server, not here: this process is
        started and destroyed by the vendor's app-server, and a plugin whose
        parent dies before it ends is never reaped — it detaches and runs on.
        See `agent_tools.SessionPort`.

        NO TIMEOUT, unlike `PUBLISH_TIMEOUT_S`: a publish is a few kilobytes,
        but a tool has no time limit, and a client that gave up would report a
        failure for a run that is still going — and, without the id below,
        invite a retry that starts a second one. The wait ends with the run,
        which Stop and the session's end cancel on the server.
        """
        out = self._post("/api/agent/internal/run_plugin",
                         {"session_id": self._session, "request_id": request_id,
                          "payload": {"dataset_dir": dataset_dir,
                                      "plugin_id": plugin_id, "params": params,
                                      "subset": subset,
                                      "section_filter": section_filter,
                                      "atlas_composition": atlas_composition}},
                         PLUGIN_RUN_WAIT_S, f"{plugin_id} was not run")
        result = out.get("result")
        if not isinstance(result, dict):
            raise RuntimeError(f"{plugin_id} returned no result.")
        return result

    def publish(self, panel: dict) -> str:
        import urllib.error
        import urllib.request
        body = json.dumps({"session_id": self._session, "panel": panel,
                           # One id per attempt, so a retried HTTP call cannot
                           # append the same result twice.
                           "request_id": str(uuid.uuid4())}).encode()
        req = urllib.request.Request(
            self._url, data=body, method="POST",
            headers={"Content-Type": "application/json",
                     "Authorization": f"Bearer {self._token}"})
        try:
            with urllib.request.urlopen(req, timeout=PUBLISH_TIMEOUT_S) as r:
                out = json.loads(r.read() or b"{}")
        except urllib.error.HTTPError as exc:
            detail = ""
            try:
                detail = json.loads(exc.read() or b"{}").get("error") or ""
            except Exception:                                   # noqa: BLE001
                pass
            raise RuntimeError(
                f"The panel was not published ({exc.code}). {detail}".strip())
        except Exception as exc:                                # noqa: BLE001
            # Deliberately does not include the URL: it is internal, and an
            # error text becomes a tool result the model may repeat.
            raise RuntimeError(
                f"The panel could not be published — the PointillViz server "
                f"did not answer ({type(exc).__name__}). Nothing was shown to "
                f"the user.")
        panel_id = out.get("id")
        if not panel_id:
            raise RuntimeError("The panel was not published: the server "
                               "returned no panel id.")
        return str(panel_id)

    async def apply_viewer_action(self, tool: str, args: dict) -> dict:
        """Ask the SERVER to gate-and-apply one viewer-control change, and
        wait for its answer — Codex's whole side of this feature.

        `can_ask=True`: Codex's app-server has no protocol message that lets
        THIS process pause a tool call for an interactive decision (see
        `backend.agent_providers.codex_app_server`'s own approval-mode
        comment), so the ask, if the session's Autopilot is set to Ask,
        happens HERE — the server blocks this HTTP call on the same browser
        approval bar Claude's in-process path raises directly, and this
        synchronous `urlopen` simply waits for it, exactly as
        `start_plugin` waits out a long-running tool.

        The timeout has to cover BOTH stages the server may go through: a
        person answering an approval bar (`PERMISSION_TIMEOUT_S`, 300s) and
        then the browser actually applying the change
        (`Session.VIEWER_ACTION_TIMEOUT_S`, 20s) — plus `PLUGIN_HTTP_GRACE_S`
        for the round trip itself.
        """
        out = self._post(
            "/api/agent/internal/viewer_action",
            {"session_id": self._session, "tool": tool, "args": args or {},
             "can_ask": True, "request_id": str(uuid.uuid4())},
            330 + PLUGIN_HTTP_GRACE_S, f"{tool} was not applied")
        return _viewer_result(out, tool)


class UdsLoopbackPort:
    """The way back to the session over a Unix-domain socket — Antigravity's
    equivalent of `LoopbackPort`, for a vendor CLI with no channel to hand
    this process an HTTP bearer at all (see `antigravity_cli._mcp_config`).

    NEITHER A SESSION ID NOR A TOKEN IS EVER SENT. The socket PATH is the
    session: the server binds one socket per session, verifies the
    connecting OS process before reading a byte of the request, and supplies
    its own recorded `publish_token` to the SAME `run_plugin_from_tool` /
    `publish_from_tool` functions `LoopbackPort` reaches over HTTP — this
    class carries no credential because it is never given one to carry.

    Carries `run_plugin`, `publish_panel` and the viewer actions — what a
    tool needs the server for; every other tool stays exactly where it
    already was; see `agent_tools.build_tools`.
    """

    def __init__(self, run_dir, socket_path):
        self.run_dir = run_dir
        self._socket_path = socket_path

    def _call(self, action: str, body: dict, timeout: float, what: str,
              max_bytes=UDS_MAX_RESPONSE_BYTES):
        """One request, one response, one connection — then closed. Every
        failure becomes RuntimeError, exactly as `LoopbackPort._post` does,
        so `publish_panel`/`run_plugin` cannot tell the two transports apart
        by their error shape.

        `max_bytes` bounds the answer; `None` reads all of it. A panel id and
        a viewer action's outcome are a few hundred bytes, so they keep the
        bound. A tool run's result is as large as the tool made it (a value
        per cell is megabytes on an ordinary dataset), so `start_plugin`
        passes `None`, which is what `LoopbackPort` does by reading the whole
        HTTP body.
        """
        import socket as socket_mod
        payload = dict(body)
        payload["action"] = action
        sock = socket_mod.socket(socket_mod.AF_UNIX, socket_mod.SOCK_STREAM)
        sock.settimeout(timeout)
        try:
            sock.connect(self._socket_path)
            sock.sendall((json.dumps(payload) + "\n").encode("utf-8"))
            try:
                sock.shutdown(socket_mod.SHUT_WR)
            except OSError:
                pass
            chunks = []
            total = 0
            while True:
                chunk = sock.recv(65536)
                if not chunk:
                    break
                chunks.append(chunk)
                total += len(chunk)
                if max_bytes is not None and total > max_bytes:
                    raise RuntimeError(f"{what} — the server's answer was too large.")
                if b"\n" in chunk:
                    break
            raw = b"".join(chunks)
        except OSError as exc:
            raise RuntimeError(
                f"{what} — the PointillViz server did not answer "
                f"({type(exc).__name__}).")
        finally:
            sock.close()
        if not raw:
            raise RuntimeError(f"{what} — the server closed the connection "
                               "without answering.")
        try:
            out = json.loads(raw.decode("utf-8", "replace").splitlines()[0])
        except (ValueError, IndexError):
            raise RuntimeError(f"{what} — the server's answer was not valid JSON.")
        if not isinstance(out, dict) or not out.get("ok"):
            detail = str((out or {}).get("error") or "") if isinstance(out, dict) else ""
            raise RuntimeError(f"{what}. {detail}".strip())
        return out.get("result")

    def start_plugin(self, dataset_dir, plugin_id, params, subset=None,
                     section_filter=None, atlas_composition=None, request_id=""):
        """Same reasoning as `LoopbackPort.start_plugin`: no timeout, because a
        run has no time limit and ends on the server.

        `atlas_composition` is forwarded unchanged inside `payload`, exactly
        as `LoopbackPort.start_plugin` forwards it inside its own JSON body —
        this class does not inspect it, only carries it; the server-side
        `_UdsLoopbackServer._dispatch` hands the whole payload dict straight
        to `agent.run_plugin_from_tool`, which is where it is re-validated
        with `view_context.validate_composition_list`.
        """
        result = self._call(
            "run_plugin",
            {"request_id": request_id,
             "payload": {"dataset_dir": dataset_dir, "plugin_id": plugin_id,
                        "params": params, "subset": subset,
                        "section_filter": section_filter,
                        "atlas_composition": atlas_composition}},
            PLUGIN_RUN_WAIT_S, f"{plugin_id} was not run", max_bytes=None)
        if not isinstance(result, dict):
            raise RuntimeError(f"{plugin_id} returned no result.")
        return result

    def publish(self, panel: dict) -> str:
        result = self._call(
            "publish_panel",
            # One id per ATTEMPT, exactly as `LoopbackPort.publish` mints
            # one — a retried CALL must not append the same panel twice, and
            # inventing one here rather than reusing whatever the model
            # passed keeps that guarantee independent of the tool layer.
            {"panel": panel, "request_id": str(uuid.uuid4())},
            PUBLISH_TIMEOUT_S, "The panel was not published")
        panel_id = (result or {}).get("id") if isinstance(result, dict) else None
        if not panel_id:
            raise RuntimeError("The panel was not published: the server "
                               "returned no panel id.")
        return str(panel_id)

    async def apply_viewer_action(self, tool: str, args: dict) -> dict:
        """Antigravity's whole side of this feature: ask the SERVER to
        gate-and-apply one viewer-control change, and wait for its answer.

        As with `LoopbackPort.apply_viewer_action`, the ask happens on the
        server: with Autopilot set to Ask it raises the approval bar and this
        call waits for the person. So the timeout covers the same two stages,
        the approval (`PERMISSION_TIMEOUT_S`) and the browser applying the
        change (`Session.VIEWER_ACTION_TIMEOUT_S`), plus `PLUGIN_HTTP_GRACE_S`
        for the round trip.
        """
        result = self._call(
            "viewer_action",
            {"tool": tool, "args": args or {}, "request_id": str(uuid.uuid4())},
            330 + PLUGIN_HTTP_GRACE_S, f"{tool} was not applied")
        return _viewer_result(result, tool)


class DisconnectedPort:
    """A `SessionPort` with no way back to the session.

    `run_dir` is real — every tool that reads or writes files works normally.
    The two members that need the server are the ones a child process cannot
    do without a channel, and they say so instead of pretending.
    """

    def __init__(self, run_dir: str):
        self.run_dir = run_dir

    def publish(self, panel: dict) -> str:
        raise RuntimeError(
            "publish_panel is not connected in this session. The tool exists "
            "and its arguments were accepted, but this PointillViz build has "
            "no channel from an out-of-process tool server back to the "
            "notebook yet, so nothing was shown to the user. Report the "
            "result as text instead, and do not retry.")

    def start_plugin(self, dataset_dir, plugin_id, params, subset=None,
                     section_filter=None, atlas_composition=None, request_id=""):
        # REFUSED rather than run here. Running it in this process is exactly
        # the thing the loopback exists to prevent: a plugin started by a
        # process the vendor can destroy is a plugin nothing will ever reap.
        # Refusing costs one tool call; the alternative costs a detached
        # subprocess for as long as it runs, with no way to stop it.
        raise RuntimeError(
            f"{plugin_id} was not run. This tool server has no channel back "
            "to the PointillViz server, and a tool started here would outlive "
            "any way of stopping it. Nothing was executed.")

    async def apply_viewer_action(self, tool: str, args: dict) -> dict:
        raise RuntimeError(
            f"{tool} was not applied. This tool server has no channel back "
            "to the PointillViz server, so there is no way to ask the user "
            "or to reach the browser tab. Nothing was executed.")


def make_port(run_dir: str):
    """A connected port when the spawner gave us one; otherwise an honest stub.

    Two DIFFERENT connected shapes, checked in the order a spawner could
    plausibly provide them: the HTTP triple (Codex, and Claude's in-process
    path never reaches this function at all) first, then the UDS socket path
    (Antigravity) — never both at once in practice, since no runtime sets
    both.
    """
    session = os.environ.get(ENV_SESSION) or ""
    token = os.environ.get(ENV_TOKEN) or ""
    url = os.environ.get(ENV_URL) or ""
    if session and token and url:
        return LoopbackPort(run_dir, session, token, url)
    socket_path = os.environ.get(ENV_UDS_SOCKET) or ""
    if socket_path:
        return UdsLoopbackPort(run_dir, socket_path)
    return DisconnectedPort(run_dir)


def tool_registry(run_dir: str, port=None):
    """The registry, bound to a port. One import, no tool logic."""
    from backend.agent_tools import build_tools
    return build_tools(port or make_port(run_dir))


def _as_mcp_result(result: dict) -> dict:
    """One tool's answer, in MCP's spelling.

    The tools answer `{"content": [...], "is_error": bool}` — the shape the
    Claude SDK wants. MCP spells the flag `isError`. That single rename is the
    whole difference between the two transports, and it lives here rather than
    in the tools.
    """
    out = {"content": list(result.get("content") or [])}
    if result.get("is_error"):
        out["isError"] = True
    return out


class StdioServer:
    def __init__(self, run_dir: str, stdin=None, stdout=None, port=None):
        self.run_dir = run_dir
        self._tools = tool_registry(run_dir, port)
        self._by_name = {t["name"]: t for t in self._tools}
        self._in = stdin or sys.stdin
        self._out = stdout or sys.stdout

    # ---- the three methods -------------------------------------------------

    def describe_tools(self) -> list:
        """`tools/list`, in the registry's order — which is the model's order."""
        return [{"name": t["name"], "description": t["description"],
                 "inputSchema": t["schema"]} for t in self._tools]

    async def call(self, name: str, arguments: dict) -> dict:
        """One tool call — through PointillViz's own policy, then the tool.

        The gate matters more here than on the in-process path, and for a
        reason worth writing down. With the Claude SDK, `can_use_tool` runs
        before the tool is dispatched, so `agent_policy.decide` sees every
        call. Nothing plays that part for a server the VENDOR started: Codex
        decides on its side and, if it decides yes, the tool would simply run.
        A vendor's reviewer — `auto_review`, or any future one — must never be
        the only thing standing in front of this app's tools, so the same
        policy is applied again, here, on this side of the boundary.

        `allow_commands=False` deliberately: this server has no Mode control
        and offers no shell, so nothing here may lean on the setting that
        makes one permissible.
        """
        entry = self._by_name.get(name)
        if entry is not None:
            from backend import agent_policy
            verdict = agent_policy.decide(
                QUALIFIED.format(name), arguments or {},
                run_dir=self.run_dir, allow_commands=False)
            if verdict != agent_policy.ALLOW:
                return {"content": [{"type": "text", "text": (
                    f"{name} was not run. PointillViz's own policy requires a "
                    f"user decision for this call ({verdict}), and this tool "
                    f"server has no way to ask for one. Nothing was executed.")}],
                    "isError": True}
        if entry is None:
            return {"content": [{"type": "text", "text": (
                f"No such tool {name!r}. This server offers: "
                f"{', '.join(self._by_name)}.")}], "isError": True}
        try:
            return _as_mcp_result(await entry["fn"](arguments or {}))
        except Exception as exc:                                # noqa: BLE001
            # A tool that raises is a bug, not a protocol failure: the client
            # gets a tool error it can show the model, and this process stays
            # up for the next call.
            from backend.agent_tools import format_exception
            return {"content": [{"type": "text", "text": format_exception(exc)}],
                    "isError": True}

    async def handle(self, msg: dict):
        """One JSON-RPC message in, zero or one out."""
        method = msg.get("method")
        rid = msg.get("id")
        params = msg.get("params") or {}
        if method == "initialize":
            return self._ok(rid, {
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {"tools": {}},
                "serverInfo": {"name": SERVER_NAME, "version": SERVER_VERSION},
            })
        if method in ("notifications/initialized", "initialized"):
            return None                       # a notification: no reply
        if method == "tools/list":
            return self._ok(rid, {"tools": self.describe_tools()})
        if method == "tools/call":
            result = await self.call(str(params.get("name") or ""),
                                     params.get("arguments") or {})
            return self._ok(rid, result)
        if rid is None:
            return None                       # unknown notification, ignored
        return {"jsonrpc": "2.0", "id": rid,
                "error": {"code": -32601, "message": f"Unknown method {method!r}"}}

    @staticmethod
    def _ok(rid, result):
        return {"jsonrpc": "2.0", "id": rid, "result": result}

    # ---- the loop ----------------------------------------------------------

    async def serve(self):
        loop = asyncio.get_running_loop()
        while True:
            line = await loop.run_in_executor(None, self._in.readline)
            if not line:
                return                        # the client closed stdin
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except ValueError:
                # Malformed input is answered, not crashed on: a client that
                # sends one bad frame must not lose the session.
                self._write({"jsonrpc": "2.0", "id": None,
                             "error": {"code": -32700, "message": "Parse error"}})
                continue
            reply = await self.handle(msg)
            if reply is not None:
                self._write(reply)

    def _write(self, msg):
        self._out.write(json.dumps(msg) + "\n")
        self._out.flush()


def main(argv=None):
    run_dir = os.environ.get(ENV_RUN_DIR) or os.getcwd()
    if not os.path.isdir(run_dir):
        print(json.dumps({"jsonrpc": "2.0", "id": None, "error": {
            "code": -32000,
            "message": f"{ENV_RUN_DIR} is not a directory: {run_dir!r}"}}),
            flush=True)
        return 2
    asyncio.run(StdioServer(run_dir).serve())
    return 0


if __name__ == "__main__":
    sys.exit(main())
