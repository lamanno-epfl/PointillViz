"""What an agent runtime owes PointillViz, and nothing more.

The Assistant's delicate parts are its TURN MACHINERY: that `running` belongs
to `_drain`'s `finally` clause, that `send` claims the turn before its first
await so two tabs cannot both pass the guard, that `close` must not cancel the
pump it is called from, that `interrupt` denies every waiting approval BEFORE
interrupting the CLI and then waits for the pump to settle. None of them is
about Claude.

So they stay in `agent.Session`, and a runtime is asked for four things:
connect, send a prompt, produce events, and stop. It translates one vendor's
protocol into the vocabulary in `backend.agent_events` and does not otherwise
participate.

## The interface

    async connect()                 open the conversation
    async send(prompt)              hand over one user turn
    stream() -> AsyncIterator       yield (kind, fields) until the turn ends
    async interrupt()               stop the turn, vendor-specific
    async close()                   release the process/connection
    is_fatal(exc) -> bool           is this error one the connection cannot
                                    survive? The SESSION decides what to do
                                    about it (drop the runtime, start a new
                                    one on the next message); only the
                                    classification is the vendor's.

Two more members are OPTIONAL, and together they are what lets a notebook be
continued after its runtime is gone (closed by New or by switching notebooks,
swept, stopped, or lost with the server):

    conversation_id() -> str|None   the runtime's OWN id for the conversation
                                    it holds — the Claude CLI's session id,
                                    Codex's thread id. The session keeps it
                                    beside the notebook's record.
    resumed: bool                   after `connect()`: True only when the
                                    runtime reopened the conversation that
                                    `RuntimeConfig.resume_id` names. A runtime
                                    that cannot reopen it raises from
                                    `connect()`.

A runtime without them still works: the session then starts a new
conversation and sends the notebook's earlier questions and answers with the
next message (`Session._carry`), which is the same answer it gives when a
reopen fails.

`stream()` yields PAIRS rather than dicts with a `kind` key, so that nothing
has to pop a field out of a mapping it does not own, and so the two halves —
what kind of event, and what is in it — are separate in the type as they are
in `emit(kind, **fields)`.

## What is deliberately NOT passed in

No environment dictionary. A runtime that receives `os.environ` receives the
API keys in it, and a subprocess it spawns inherits them; the Assistant's own
threat model says an agent with a shell can read anything the server process
can. So a runtime is given a small explicit `RuntimeConfig` and derives what
else it needs itself, from values it can defend. `ClaudeSDKRuntime._env`
returns four variables, all computed, none copied.

No `Session` either — only the `SessionPort` from `backend.agent_tools`
(`run_dir` and `publish`), which is the same port the tools already take, plus
one bound coroutine for the permission gate. One port, two consumers, rather
than a second interface saying the same thing.

## Request ids

Two ids meet at the permission gate and they are not the same thing:

  the PROVIDER's id     whatever the vendor calls this tool call — the SDK's
                        `tool_use_id`, Codex's `itemId`/`approvalId`. It may
                        be absent, and it may be reused.
  PointillViz's id      the routing key the browser answers with, guaranteed
                        unique among the requests still waiting.

A runtime passes the first as a hint (`provider_request_id`); `Session`
derives the second. Claude needs nothing more than that. Codex keeps its own
mapping, because its answer must be addressed back to `itemId` — which is
exactly why the two are named apart here rather than conflated into one
string.
"""

from __future__ import annotations

import asyncio
import logging
import re
import threading
import time
from dataclasses import dataclass

_LOG = logging.getLogger("pointillviz.assistant")

#: How long a probe result is reused. The panel asks for status on every open,
#: every Retry and every resume, and a probe spawns a CLI process to ask it —
#: at a few hundred milliseconds each, that is a process per click. Ten seconds
#: is short enough that "sign in, then press Retry" still works on the second
#: press, and long enough that opening the panel twice does not fork twice.
#: `status(force=True)` skips it, which is what Retry uses.
PROBE_CACHE_S = 10

_CACHE: dict = {}


@dataclass(frozen=True)
class ProviderSpec:
    """One registered runtime. Adding a provider is one of these plus a file.

    `load` is a callable returning the runtime CLASS, called late — importing
    a provider module reaches its vendor's SDK, and PointillViz must stay
    importable and runnable with none of them installed.
    """

    id: str
    label: str
    load: callable


def _load_claude():
    from backend.agent_providers.claude_sdk import ClaudeSDKRuntime
    return ClaudeSDKRuntime


def _load_codex():
    from backend.agent_providers.codex_app_server import CodexAppServerRuntime
    return CodexAppServerRuntime


def _load_antigravity():
    from backend.agent_providers.antigravity_cli import AntigravityCLIRuntime
    return AntigravityCLIRuntime


#: The registry. Ordered: the first entry is the default when nobody chooses.
PROVIDERS = {
    "claude": ProviderSpec(id="claude", label="Claude Code", load=_load_claude),
    "codex": ProviderSpec(id="codex", label="ChatGPT Codex", load=_load_codex),
    "antigravity": ProviderSpec(id="antigravity", label="Google Antigravity",
                                load=_load_antigravity),
}

DEFAULT_PROVIDER = "claude"


def get(provider_id: str) -> ProviderSpec:
    spec = PROVIDERS.get(provider_id or DEFAULT_PROVIDER)
    if spec is None:
        raise KeyError(f"No such assistant provider {provider_id!r}; "
                       f"available: {', '.join(PROVIDERS)}")
    return spec


def probe(provider_id: str, force: bool = False) -> dict:
    """Ask one provider whether it could run, without changing anything.

    The contract every `probe()` obeys, and the reason it is stated here
    rather than left to each implementation:

      READ-ONLY        it may not log anybody in, refresh a token, write a
                       config file or touch a credential. A status check that
                       could start an authentication would be a phishing shape
                       in a web page. The sign-in belongs to the vendor's own
                       CLI, and only a press of the card's button starts it
                       (backend/agent_login.py).
      NON-INTERACTIVE  no prompt may ever wait for input; a subprocess gets
                       stdin closed, not inherited.
      BOUNDED          a timeout, always. This runs on an HTTP thread that a
                       browser is waiting on.
      FAULT-TOLERANT   it returns a dict describing the failure. It does not
                       raise, and a broken provider must not take the status
                       route — or the other providers — down with it.

    Returns {id, label, available, failure, reason, state, auth:{...}}.
    `state` is one of `ready`, `logged_out`, `missing`, `error` — the four the
    panel renders differently — and it is DERIVED FROM FIELDS, never from the
    wording of `reason`. `reason` is human-readable explanation and nothing
    else; a provider that rephrases it must not change how it is classified.
    """
    spec = get(provider_id)
    now = time.time()
    hit = _CACHE.get(spec.id)
    if hit and not force and now - hit[0] < PROBE_CACHE_S:
        return hit[1]
    try:
        result = spec.load().probe()
    except Exception as exc:                                    # noqa: BLE001
        # A provider whose module will not even import is a broken provider,
        # not a broken app: it reports `error` and the others still answer.
        _LOG.error("probe for provider %s failed: %s", spec.id, exc)
        result = {"available": False, "failure": PROBE_FAILED,
                  "reason": f"{type(exc).__name__}: {exc}",
                  "auth": {"state": AUTH_UNKNOWN}}
    failure = result.get("failure")
    if failure not in (None, NOT_INSTALLED, PROBE_FAILED):
        failure = PROBE_FAILED
    out = {
        "id": spec.id,
        "label": spec.label,
        "available": bool(result.get("available")),
        "failure": failure,
        "reason": str(result.get("reason") or ""),
        "auth": _auth(result.get("auth")),
    }
    out["state"] = _state(out)
    _CACHE[spec.id] = (now, out)
    return out


#: Why a runtime cannot be used. A CLOSED set, because the panel branches on
#: it: `not_installed` is something the user fixes with an install command,
#: `probe_failed` is something that went wrong while asking and may well work
#: on the next Retry. A field rather than the first words of `reason`, so a
#: provider that rewords its own error message cannot silently change which
#: card the user sees.
NOT_INSTALLED = "not_installed"
PROBE_FAILED = "probe_failed"

#: Whether anybody is authenticated. Separate from HOW, because a provider may
#: be able to answer the first and not the second.
AUTH_YES = "authenticated"
AUTH_NO = "unauthenticated"
AUTH_UNKNOWN = "unknown"

#: Set by a provider that CANNOT determine its sign-in state without risking
#: something the probe contract forbids — a login prompt, a browser, a paid
#: call. It is a statement about the INTERFACE, not about the user: "no
#: read-only question exists that answers this".
#:
#: WHY IT IS A DECLARED FLAG AND NOT A PROVIDER ID. `AUTH_UNKNOWN` has its own
#: meaning — "I asked and could not understand the answer" — which is a
#: FAULT, and a faulty probe must keep leading to `logged_out` so the user is
#: told to sign in. A provider whose interface offers no question at all is a
#: different fact and needs a different answer, or the only honest report
#: available to it ("unknown") would also be the report that locks it out.
#: Declaring it here, rather than branching on `spec.id` in `_state`, keeps the
#: registry provider-neutral: Claude and Codex never set it.
AUTH_UNDETERMINABLE = "undeterminable"

#: HOW, as a non-secret mode. Provider-neutral by design: `subscription` covers
#: Claude's `claude.ai` login and Codex's `chatgpt` account alike, and the
#: vendor's own word is carried beside it in `mode_label` for display. Never
#: inferred from a token, a key's shape or a credential file — only mapped from
#: what the official status interface reports, and `unknown` whenever that
#: interface says something this app has not seen before.
MODE_SUBSCRIPTION = "subscription"
MODE_API_KEY = "api_key"
MODE_NONE = "none"
MODE_UNKNOWN = "unknown"

_AUTH_STATES = (AUTH_YES, AUTH_NO, AUTH_UNKNOWN)
_AUTH_MODES = (MODE_SUBSCRIPTION, MODE_API_KEY, MODE_NONE, MODE_UNKNOWN)


def _auth(raw) -> dict:
    """Normalise one provider's auth report, and refuse to guess.

    A provider may answer with `state` and `mode`; anything it leaves out or
    gets wrong becomes `unknown` rather than a default that reads as a fact.
    `logged_in` is kept as a mirror of `state` because the panel and tests
    read it.
    """
    raw = dict(raw or {})
    state = raw.get("state")
    if state not in _AUTH_STATES:
        # Only a provider that said nothing at all falls back to the boolean.
        state = AUTH_YES if raw.get("logged_in") else (
            AUTH_NO if "logged_in" in raw else AUTH_UNKNOWN)
    mode = raw.get("mode")
    if mode not in _AUTH_MODES:
        mode = MODE_NONE if state == AUTH_NO else MODE_UNKNOWN
    out = dict(raw)
    out["state"] = state
    out["mode"] = mode
    out["mode_label"] = str(raw.get("mode_label") or "")
    out["logged_in"] = state == AUTH_YES
    # Only ever True for a provider that said so, and only meaningful together
    # with `state == AUTH_UNKNOWN`. Never inferred.
    out[AUTH_UNDETERMINABLE] = bool(raw.get(AUTH_UNDETERMINABLE)) and \
        state == AUTH_UNKNOWN
    return out


def _state(entry: dict) -> str:
    """The five states the gate distinguishes. `checking` is the browser's.

    A mapping over fields. No string is read for its wording.

    `unknown` is the narrowest: an INSTALLED runtime whose
    interface offers no read-only way to ask whether anybody is signed in. It
    is selectable — a user who is signed in must not be locked out by this
    app's inability to check — and it is NOT `ready`, because `ready` is a
    claim that somebody is authenticated and nothing here knows that. The
    difference the user sees is a picker entry that can be chosen and says
    "sign-in state unknown", instead of a disabled one that says "sign in".

    A probe that merely FAILED to understand its own CLI still reports
    `logged_out`: that is a fault, the user can act on it, and telling them
    "unknown, try anyway" would hide a broken adapter behind a shrug.
    """
    if not entry["available"]:
        return "error" if entry.get("failure") == PROBE_FAILED else "missing"
    auth = entry["auth"]
    if auth["state"] == AUTH_YES:
        return "ready"
    if auth["state"] == AUTH_UNKNOWN and auth.get(AUTH_UNDETERMINABLE):
        return "unknown"
    return "logged_out"


def statuses(force: bool = False) -> list:
    """Every registered provider, probed. Never raises."""
    return [probe(pid, force=force) for pid in PROVIDERS]


@dataclass(frozen=True)
class RuntimeConfig:
    """Everything a runtime is told, explicitly.

    Small on purpose. Anything that has to be added here later is a decision
    made in the open, rather than something that arrived inside a dictionary
    nobody audits.

    `system_prompt`   what the model is told about PointillViz before the
                      first message.
    `workspace_dirs`  the directories the session may reach — the checkout and
                      the datasets. A scoping decision that belongs to this
                      app, not to a vendor's defaults.
    `resume_id`       the runtime's own id of a conversation to reopen (see
                      `conversation_id()` above), or None for a new one.
    """

    system_prompt: str
    workspace_dirs: tuple = ()
    model: str | None = None
    effort: str | None = None
    resume_id: str | None = None


# Model discovery is separate from the cheap status probe: opening the viewer
# should not start two SDKs just to render its Assistant launcher. `probe`
# runs on every panel open and is bounded and cheap; a catalog read starts a
# CLI process and is not, so it has its own route, its own cache and its own
# concurrency rule.

#: How long a good catalog is reused. Model lists change when a CLI is
#: upgraded, which is not something that happens inside one sitting.
MODEL_CACHE_S = 300

#: How long a FAILED read is remembered. Not zero, which is the tempting
#: answer: `model_settings` calls this from the session-creation path, so a
#: provider that fails SLOWLY — installed and signed in, but its model list
#: never answering — would otherwise make every new session pay the full
#: timeout again, one browser click at a time. Ten seconds is the bargain
#: `PROBE_CACHE_S` already makes: short enough that "fix it, then press
#: Refresh" works on the second press, and `force=True` skips it outright.
MODEL_FAIL_CACHE_S = 10

#: The ceiling on one read. It runs on an HTTP thread a browser is waiting on.
MODEL_READ_TIMEOUT_S = 30

_MODEL_CACHE: dict = {}     # provider id -> (expires_at, catalog)
_MODEL_READS: dict = {}     # provider id -> Event for the read in flight
#: Guards both dicts above and is NEVER held across a read: a lock held around
#: the whole round trip would make a warm cache hit — including one on the
#: session-creation path — queue behind somebody else's Refresh for up to the
#: full timeout.
_MODEL_GUARD = threading.Lock()


def _cached_catalog(pid: str, force: bool):
    hit = _MODEL_CACHE.get(pid)
    return hit[1] if hit and not force and time.monotonic() < hit[0] else None


def model_catalog(provider_id: str, force: bool = False) -> dict:
    """One runtime's model list: what it has, and which efforts each supports.

    Returns `{provider, models: [...], efforts: [...], error}`. Each model
    carries `{id, label, description, efforts, default_effort, is_default}`.
    `efforts` on a model is ITS OWN list, not a global one — that is the whole
    reason this is asked for rather than tabulated.

    Three properties, each with a caller that needs it:

      CHEAP ON A HIT      the cache is read without waiting for anything.
                          `model_settings` calls this while a browser is
                          waiting for its session, and must never queue behind
                          another tab's Refresh.
      ONE READ AT A TIME  a read spawns a CLI process, so N callers must not
                          spawn N of them. The first claims the read; the rest
                          wait on it and take its answer — `force` included,
                          because a forced read already in flight IS the fresh
                          answer the second Refresh is asking for.
      NEVER RAISES        like `probe`. A failure comes back as an error dict
                          the panel renders and can retry, never as a 500 and
                          never as a provider taking the route down.
    """
    spec = get(provider_id)
    while True:
        with _MODEL_GUARD:
            hit = _cached_catalog(spec.id, force)
            if hit is not None:
                return hit
            running = _MODEL_READS.get(spec.id)
            if running is None:
                done = _MODEL_READS[spec.id] = threading.Event()
                break
        # Somebody is already asking this runtime. Wait for their answer rather
        # than starting a second process, then read the cache they filled. The
        # wait is bounded above the read's own ceiling so a reader that dies
        # without clearing its Event cannot park this thread forever.
        running.wait(MODEL_READ_TIMEOUT_S + 10)
        force = False
        with _MODEL_GUARD:
            hit = _cached_catalog(spec.id, False)
            if hit is not None:
                return hit
        # Their read left nothing usable. Round again and claim it ourselves.
    try:
        try:
            result = asyncio.run(asyncio.wait_for(spec.load().models(),
                                                  MODEL_READ_TIMEOUT_S))
            out, ttl = dict(result, provider=spec.id, error=None), MODEL_CACHE_S
        except Exception as exc:                                # noqa: BLE001
            # Defaults and custom model ids stay usable when discovery fails.
            _LOG.warning("model list for provider %s failed: %s", spec.id, exc)
            out = {"provider": spec.id, "models": [], "efforts": [],
                   "error": f"Could not load models: {exc}"}
            ttl = MODEL_FAIL_CACHE_S
        with _MODEL_GUARD:
            _MODEL_CACHE[spec.id] = (time.monotonic() + ttl, out)
        return out
    finally:
        with _MODEL_GUARD:
            _MODEL_READS.pop(spec.id, None)
        done.set()


#: Every effort level any registered runtime uses. A spelling gate only — what
#: a given MODEL accepts is narrower, and is read from that runtime's catalog.
EFFORTS = ("none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra")

#: A model id as a SHAPE. No leading '-', no whitespace, no shell metacharacter
#: — so a value cannot become a flag on a runtime that puts it on a command
#: line — but otherwise wide enough for every id anybody actually ships:
#: `sonnet`, `sonnet[1m]`, `claude-opus-4-5-20251101`, `gpt-5.4-mini`,
#: `claude-sonnet-4@20250514` (Vertex), `us.anthropic.claude-…-v1:0` (Bedrock).
_MODEL_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:/@\[\]-]{0,199}")


def model_settings(provider_id: str, model=None, effort=None) -> dict:
    """Validate a user's choices before a session or a subprocess exists.

    The two fields are checked differently, on purpose.

    `model` is checked as a SHAPE and never against the catalog. A whitelist
    here would restore exactly the stale table `model_catalog` exists to avoid,
    and would break the panel's *Other model…* field, whose whole job is to
    reach a version-pinned id the catalog does not list.

    `effort` IS checked against the catalog, because it is a closed vocabulary
    the runtime enumerates PER MODEL: `gpt-5.4-mini` stops at `xhigh` where
    `gpt-6-astra` reaches `ultra`. Refusing costs a 400; letting it through
    costs a session, a subprocess and a turn that fails at the far end.

    The one thing that cannot be checked strictly is an effort on a model the
    catalog does not list — a pinned id, or one that shipped this morning. Its
    levels are unknowable, so the value is held only to that RUNTIME's overall
    vocabulary and passed on. That is a weaker check and is not described as a
    stronger one: the refusal it can produce says the level is unknown to the
    runtime, not that it is unsupported by a model nothing here has seen.
    """
    for key, value in (("model", model), ("effort", effort)):
        if value is not None and not isinstance(value, str):
            raise ValueError(f"{key} must be a string.")
    model = (model or "").strip() or None
    effort = (effort or "").strip() or None
    if model and not _MODEL_ID.fullmatch(model):
        raise ValueError("A model ID may not contain spaces or start with '-'.")
    if effort:
        if effort not in EFFORTS:
            raise ValueError("Unknown thinking effort.")
        catalog = model_catalog(provider_id)
        if catalog.get("error"):
            raise ValueError("Load the model list before choosing a thinking "
                             "effort. " + catalog["error"])
        entry = next((m for m in catalog["models"] if m["id"] == model), None) if model else \
            next((m for m in catalog["models"] if m.get("is_default")), None)
        if entry is not None:
            if effort not in entry["efforts"]:
                raise ValueError(f"Thinking effort '{effort}' is not supported "
                                 f"by {entry['id']}.")
        elif effort not in catalog.get("efforts", ()):
            # Either a model this runtime does not list, or a runtime that
            # names no default. Both mean the per-model list is unknown, so
            # only the runtime-wide vocabulary can be held against the value.
            raise ValueError(f"This runtime has no thinking effort '{effort}'.")
    return {"model": model, "effort": effort}
