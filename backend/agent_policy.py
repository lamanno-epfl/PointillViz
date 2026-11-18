"""The Assistant's permission policy, as a decision that needs no provider.

The four rules — this app's own MCP tools, the read-only allow list, a write
inside the session's run directory, the Bash switch — decide whether a
language model may act without asking, and a rule like that must be testable
directly, not only by proxy through a callback that needs an agent SDK.

So the DECISION lives here and takes values rather than a session: a tool
name, its arguments, a run directory and the Bash switch in, `ALLOW` or `ASK`
out. Nothing in this module imports a client, a transport or a provider, and
nothing in it awaits — which is what makes the whole policy reachable from
plain Python on a machine with no agent installed at all.

What is deliberately NOT here: everything that happens after `ASK`. Raising
the prompt, the future the browser resolves, the five-minute timeout and the
two events it emits are TRANSPORT — they differ per agent runtime and they
stay in `backend.agent`. That split is the point. Each runtime arrives
with the same question in a different envelope (Codex sends
`item/commandExecution/requestApproval` over JSON-RPC where the Claude SDK
calls a coroutine), and it must reach the same answer through the same code,
or the two paths drift and the panel's promise — "a command that changes
something waits for your approval" — becomes true of only one of them.

`backend.agent` re-exports every public name here, because callers reach them
as `agent.contained`, `agent.AUTO_ALLOW` and `agent._describe_call`.
"""

from __future__ import annotations

import json
import os

#: Tools allowed without ever asking. LOCAL reads and inspection only, plus
#: this app's own MCP server (which cannot do anything a browser request could
#: not already do) and the model's own scratchpad.
#:
#: `WebFetch` and `WebSearch` are deliberately NOT in here. They are reads,
#: but they are reads that leave the machine, and the difference is the whole
#: point of the Ask mode. `Read`, `Glob` and `Grep` carry no path containment —
#: deliberately, because the model has to be able to read the repo and the
#: datasets — so with egress auto-approved the pair would compose into
#: `Read('~/.ssh/id_rsa')` followed by `WebFetch('https://…/?d=…')`, with no
#: prompt, no approval bar and no record in any method drawer, on a panel whose
#: own control is labelled "a command that changes something waits for your
#: approval".
#:
#: They are not forbidden — they go through the approval bar like Bash, where
#: the user sees the URL before it is fetched.
AUTO_ALLOW = {
    "Read", "Glob", "Grep", "NotebookRead", "TodoWrite",
}
AUTO_ALLOW_PREFIXES = ("mcp__pointillviz__",)

#: The tools whose target path decides the answer. Named here rather than
#: written inline so the write rule and the argument keys it reads (see
#: `decide`) stay in one place; an editing tool added to one and not the
#: other would be checked against the wrong argument key, as NotebookEdit's
#: `notebook_path` shows.
WRITE_TOOLS = ("Write", "Edit", "NotebookEdit")

#: The three answers `decide()` itself can give. Strings rather than an enum
#: because they cross a process boundary in every runtime that uses them,
#: and "allow"/"ask"/"deny" survive JSON without a codec. The four rules
#: below never produce `DENY`, because every tool either reads local state or
#: writes inside the run directory, so there is nothing to say an outright no
#: to. Viewer control's `Off` state is what means "refuse, and do not even
#: ask" — see `viewer_control_decision`.
ALLOW = "allow"
ASK = "ask"
DENY = "deny"

#: The tools that move the LIVE browser rather than reading a file or writing
#: into the session's own run directory — camera, tabs, paint layer,
#: sections, selection. Named here, in the shared policy module, rather than
#: inline in `agent_tools.py`, because "is this a viewer-control tool" is a
#: policy question a future tool addition must answer in exactly one place.
#:
#: Deliberately NOT folded into `AUTO_ALLOW_PREFIXES`'s blanket
#: `mcp__pointillviz__` rule, and deliberately NOT given a branch inside
#: `decide()` either: `decide()` (and the SDK-level `can_use_tool`/Codex
#: static `approval_mode` it feeds) answers "does the outer harness need to
#: show ITS OWN prompt", which stays ALLOW for these like every other
#: pointillviz tool. The real gate — Off refuses outright, Ask suspends for a
#: live person, Allow proceeds — is `viewer_control_decision`, consulted
#: again inside the tool body itself (`agent.Session.apply_viewer_action`),
#: so it is enforced identically whether the caller is Claude's in-process
#: SDK, Codex's out-of-process app-server, or Antigravity's — none of which
#: can be trusted to have asked on this app's behalf.
VIEWER_CONTROL_TOOLS = frozenset({
    "mcp__pointillviz__set_viewer_camera",
    "mcp__pointillviz__focus_on",
    "mcp__pointillviz__set_viewer_tab",
    "mcp__pointillviz__set_viewer_paint",
    "mcp__pointillviz__paint_values",
    "mcp__pointillviz__set_viewer_sections",
    "mcp__pointillviz__set_viewer_panel_state",
    "mcp__pointillviz__set_viewer_selection",
    "mcp__pointillviz__clear_viewer_selection",
})

#: Viewer actions that travel the same browser round trip but change nothing
#: the user sees: `capture_view` reads the canvas the way `get_view_context`
#: reads the view's state. `Session.apply_viewer_action` sends these straight
#: to the browser, under any Viewer control setting, Off included.
VIEWER_READ_ACTIONS = frozenset({"capture_view"})

#: The three states the notebook-scoped "Viewer control" setting can hold.
#: Off is the default for every new notebook and is never carried over from
#: one to the next — see `agent.Session.__init__`.
VIEWER_CONTROL_STATES = ("off", "ask", "allow")


def viewer_control_decision(viewer_control: str) -> str:
    """Off/Ask/Allow, as one of `decide()`'s own three answers.

    The ONE place this app decides what the three states mean, so a provider
    cannot each interpret "Ask" its own way. An unrecognised value is treated
    as Off rather than Allow — the safe default when something upstream sent
    a value this function does not know, matching `decide()`'s own posture of
    never guessing its way to a wider permission than it was actually given.
    """
    return {"off": DENY, "ask": ASK, "allow": ALLOW}.get(viewer_control, DENY)


def contained(path, directory) -> bool:
    """Is `path` inside `directory`, resolving a relative path against it?

    Two things this has to get right, and they pull in different directions.

    The relative case is the one that matters for the WRITE policy. A tool call
    carrying `file_path: "analyze.py"` would otherwise be resolved against the
    SERVER process's cwd — which is the repo root, not the session's run
    directory — and a write the policy means to allow would be refused, stalling
    on a permission prompt for something the user already said yes to. The CLI
    runs with cwd set to the run directory, so resolving against it is what the
    model actually meant.

    And it must resolve SYMLINKS, which `os.path.abspath` does not. `abspath` is
    pure string arithmetic: a symlink `runs/<id>/out.png -> /etc/shadow` has an
    absolute path that is textually inside the run directory, so an abspath
    check declares it contained and the file is written, published and served.
    `realpath` follows the link and the containment check then means what it
    says. Both sides are resolved, because the run directory itself may sit
    under a symlinked prefix (`/tmp` on macOS is the everyday case) and
    comparing a resolved path against an unresolved root fails every time.
    """
    if not path:
        return False
    d = os.path.realpath(directory)
    raw = str(path)
    p = os.path.realpath(raw if os.path.isabs(raw) else os.path.join(d, raw))
    return p == d or p.startswith(d + os.sep)


def describe_call(name: str, args: dict) -> str:
    """One line naming what a tool call would actually do.

    This is what a user reads before pressing Allow, so it shows the ARGUMENT
    that carries the risk — the command, the path, the URL — rather than a
    pretty-printed blob they will not read.
    """
    args = args or {}
    # `notebook_path` is in this list because NotebookEdit does not have a
    # `file_path` — without it, the one tool that rewrites a notebook would
    # fall through to the json.dumps blob below, which is the exact outcome
    # this function exists to prevent.
    for key in ("command", "file_path", "notebook_path", "path", "pattern",
                "url", "prompt"):
        if args.get(key):
            value = str(args[key]).replace("\n", " ")
            return value[:400]
    if not args:
        return ""
    return json.dumps(args, default=str)[:400]


def is_effectful(tool: str) -> bool:
    """Would this call be asked about, if the Mode control were on `Ask`?

    That question IS what the panel's effectful marking means, so it is
    answered by the policy rather than by a second list somewhere else. Two
    lists can disagree — a panel calling `WebFetch` effectful while
    `AUTO_ALLOW` waves it through — and that disagreement is an exfiltration
    path. One source, asked twice, cannot drift.

    Deliberately conservative in the one place it has to guess: with no
    arguments, a write has no path to be contained by, so it is effectful.
    Marking a call harmless is the answer that costs something if it is wrong;
    marking it effectful only costs an icon.

    Takes the tool's FULL name as the runtime knows it (`mcp__pointillviz__…`,
    not the shortened display name), because the allow-list prefix is part of
    that name.
    """
    return decide(tool, {}, run_dir="", allow_commands=False) == ASK


def decide(tool: str, args: dict, *, run_dir: str, allow_commands: bool) -> str:
    """`ALLOW` this call outright, or `ASK` the user first?

    The four rules, in the order they were written, because the order is part
    of the meaning: the allow list is checked before the write rule, so a tool
    on it is never subjected to a path check it has no path for.

    Note that `ASK` is not "deny". It is "this one needs a human", and who is
    asked, how long they have and what happens when nobody answers belongs to
    whichever runtime is driving — see this module's docstring.
    """
    args = args or {}
    if tool in AUTO_ALLOW or tool.startswith(AUTO_ALLOW_PREFIXES):
        return ALLOW
    # `notebook_path` as well as `file_path`: NotebookEdit's parameter is
    # the former, and without it every notebook edit inside the session's
    # OWN run directory — the one place the policy means to allow without
    # asking — would stall on a prompt.
    if tool in WRITE_TOOLS and contained(
            args.get("file_path") or args.get("notebook_path"), run_dir):
        return ALLOW
    # Note what this switch does NOT cover, because the UI label has to
    # match it: Claude Code classifies trivially read-only commands itself
    # and approves them before can_use_tool is ever called. With the switch
    # OFF, `touch /tmp/x` prompts and is blocked, while `echo hello` still
    # runs. That is the right split — gating `ls` would make the assistant
    # unusable — but "every command asks" would be a false promise.
    if tool == "Bash" and allow_commands:
        return ALLOW
    return ASK
