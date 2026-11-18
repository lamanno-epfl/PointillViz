"""The Claude adapter: PointillViz's tools, as an in-process MCP server.

One function, and everything Claude-specific about the tool layer is in it —
`create_sdk_mcp_server` and the SDK's `@tool` decorator. The tools themselves
live in `backend.agent_tools`, which imports no runtime at all.

The split exists because the in-process arrangement is a privilege of the
Claude Agent SDK rather than a property of MCP. The SDK takes a server object
and runs its handlers on this process's own event loop, which is what lets
`run_plugin` reach the plugin registry the Tools tab reads and lets
`publish_panel` append straight to the event list the browser is polling.
Codex's app-server spawns its MCP servers itself, over stdio, from a config it
is handed; the same tools have to arrive there through a child process
and a loopback call. Two wrappers over one registry, rather than two
registries.

This module is imported only where the SDK is already required — see
`agent.Session.start`, which imports it inside the coroutine so that
`backend.agent` stays importable on a machine with no SDK installed.
"""

from __future__ import annotations

from claude_agent_sdk import create_sdk_mcp_server, tool

from backend.agent_tools import build_tools


def build_server(session):
    """One in-process MCP server bound to one Assistant session.

    `session` is the `agent.Session` whose event list `publish_panel` appends
    to and whose run directory a figure must be inside; it satisfies
    `agent_tools.SessionPort` by being itself. Bound per session rather than
    global so two browser tabs cannot publish into each other's notebook.

    The registry's order is carried into the server unchanged — it is the
    order the model is shown its tools in.
    """
    return create_sdk_mcp_server(
        name="pointillviz",
        version="0.1.0",
        tools=[tool(t["name"], t["description"], t["schema"])(t["fn"])
               for t in build_tools(session)],
    )
