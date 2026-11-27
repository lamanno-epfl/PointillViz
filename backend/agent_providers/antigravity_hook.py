"""The Antigravity CLI's pre-tool hook: one tool call in, PointillViz's decision out.

`agy` runs this before every tool call of the session's agent, with the call as
JSON on stdin, and reads one JSON decision from stdout:

    {"decision": "auto_approve"}                  the call runs
    {"decision": "deny", "reason": "..."}         it does not; the model reads the reason

The decision is not made here. This script carries the call to the PointillViz
server over the session's Unix-domain socket (`_UdsLoopbackServer` in
`antigravity_cli.py`, action `tool_gate`), where the session's own gate answers:
its policy first and, when the policy says so, the person at the approval bar.
The wait for that person is the server's; this script only stays connected.

    python -I antigravity_hook.py <socket path> [<seconds to wait>]

EVERY FAILURE IS A DENIAL. No socket, no answer, an answer that is not the
expected shape, an input that is not a tool call: each prints a `deny`. `agy`
itself refuses the call when this script exits non-zero, prints anything else or
outlives its time limit, so no path through here or around it runs a tool that
was not allowed.

Standard library only, and nothing from PointillViz is imported: it is started
with `-I` by a process this app does not control, once per tool call.
"""

from __future__ import annotations

import json
import socket
import sys

#: The socket action this script speaks. `antigravity_cli.GATE_ACTION` is the
#: same string.
ACTION = "tool_gate"

#: How long the answer may take when the command line names no limit.
DEFAULT_WAIT_S = 320.0

#: The most this script reads of `agy`'s event, and of the server's answer.
MAX_EVENT_BYTES = 8 * 1024 * 1024
MAX_ANSWER_BYTES = 64 * 1024

#: A string argument longer than this is cut before it is sent. The server
#: decides on a tool's name, its target path, its command line or its address;
#: a file's whole new content is none of those.
MAX_ARG_CHARS = 4000

#: The request must stay under the socket's own message limit.
MAX_REQUEST_BYTES = 256 * 1024


def trim(value, depth=0):
    """`value` with long strings cut and deep nesting dropped."""
    if isinstance(value, str):
        return value if len(value) <= MAX_ARG_CHARS else value[:MAX_ARG_CHARS]
    if isinstance(value, (bool, int, float)) or value is None:
        return value
    if depth >= 4:
        return None
    if isinstance(value, dict):
        return {str(k)[:200]: trim(v, depth + 1) for k, v in list(value.items())[:64]}
    if isinstance(value, (list, tuple)):
        return [trim(v, depth + 1) for v in list(value)[:64]]
    return None


def request_for(event) -> dict:
    """The socket request for one hook event. ValueError when it names no tool."""
    call = event.get("toolCall") if isinstance(event, dict) else None
    if not isinstance(call, dict) or not str(call.get("name") or "").strip():
        raise ValueError("the hook event names no tool call")
    args = call.get("args")
    request = {"action": ACTION, "tool": str(call["name"])[:200],
               "args": trim(args) if isinstance(args, dict) else {},
               "step": event.get("stepIdx")}
    if len(json.dumps(request).encode("utf-8")) > MAX_REQUEST_BYTES:
        # Too large even after trimming: the names of the arguments still say
        # what kind of call it is, and the server asks the person about it.
        request["args"] = {str(k)[:200]: None for k in list((args or {}).keys())[:64]}
    return request


def ask(socket_path: str, request: dict, wait_s: float) -> dict:
    """One request, one answer, one connection. Raises on any failure."""
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    sock.settimeout(wait_s)
    try:
        sock.connect(socket_path)
        sock.sendall((json.dumps(request) + "\n").encode("utf-8"))
        chunks, total = [], 0
        while True:
            chunk = sock.recv(65536)
            if not chunk:
                break
            chunks.append(chunk)
            total += len(chunk)
            if total > MAX_ANSWER_BYTES:
                raise ValueError("the answer was too large")
            if b"\n" in chunk:
                break
    finally:
        sock.close()
    answer = json.loads(b"".join(chunks).decode("utf-8", "replace").splitlines()[0])
    if not isinstance(answer, dict):
        raise ValueError("the answer was not an object")
    return answer


def decide(socket_path: str, raw: str, wait_s: float) -> dict:
    """`agy`'s event text in, the decision to print out. Never raises."""
    try:
        request = request_for(json.loads(raw))
    except (ValueError, TypeError):
        return {"decision": "deny",
                "reason": "PointillViz could not read this tool call, so it was not run."}
    try:
        answer = ask(socket_path, request, wait_s)
    except Exception:                                           # noqa: BLE001
        return {"decision": "deny",
                "reason": ("PointillViz did not answer, so this tool call was not "
                           "run. The session may have been stopped or closed.")}
    result = answer.get("result") if answer.get("ok") else None
    if isinstance(result, dict) and result.get("allowed") is True:
        return {"decision": "auto_approve"}
    reason = ""
    if isinstance(result, dict):
        reason = str(result.get("message") or "")
    elif not answer.get("ok"):
        reason = str(answer.get("error") or "")
    return {"decision": "deny",
            "reason": (reason or "PointillViz did not allow this tool call.")[:600]}


def main(argv=None) -> int:
    argv = list(sys.argv[1:] if argv is None else argv)
    if not argv:
        print(json.dumps({"decision": "deny",
                          "reason": "PointillViz's hook was started without its socket."}))
        return 0
    try:
        wait_s = float(argv[1]) if len(argv) > 1 else DEFAULT_WAIT_S
    except ValueError:
        wait_s = DEFAULT_WAIT_S
    raw = sys.stdin.read(MAX_EVENT_BYTES)
    print(json.dumps(decide(argv[0], raw, wait_s)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
