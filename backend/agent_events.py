"""The event vocabulary — the contract between any runtime and the notebook.

Everything the user sees is an event. The renderer in
frontend/js/assistant.js is a pure function of the stream, which is what makes
`<run_dir>/events.jsonl` a replayable record rather than a log: reopening a
session hands the same events back through the same renderer and rebuilds the
notebook. That property is the whole reason this file exists. A field that is
missing, misnamed or of the wrong type does not fail loudly at the time — it
fails weeks later, in a replay, on a machine where nobody can reproduce what
produced it.

The shape lives here rather than in the call sites and a `switch` in the
frontend that happen to agree with them, because several runtimes write the
stream, each translating a foreign protocol into these names, and the first
thing a translation gets wrong is a field name.

## What is checked

* the KIND must be one of the ten below
* every REQUIRED field must be present and of the declared type
* every OPTIONAL field, when present, must be of the declared type
* a small number of fields are ENUMS (`status.state`, `permission_resolved.
  behavior`) and are checked against their values, because those are what a
  translation gets wrong in a way that types cannot catch
* `bool` is not accepted where a number is declared, even though Python says
  it is an `int`: `turns=True` is a bug, not one turn
* UNKNOWN FIELDS ARE REFUSED — see below
* `i`, `t` and `ts` may not be passed at all: `Session.emit` stamps them, they
  are not a producer's to set

## Why unknown fields are refused rather than carried

Permissiveness is the usual choice for a wire format, and it is the wrong one
here. Nothing downstream can consume a field this file does not know about:
the frontend renders named fields, and the replay is only as good as the
agreement between producer and renderer. So an unexpected field is one of two
things — a typo for a field that IS in the contract (`request` for
`request_id`), or a vocabulary extension that has not been made yet. The first
must be caught; the second belongs in THIS FILE, where the frontend and the
next provider can both see it. Carrying it silently would let a provider write
records only it can read.

There is deliberately no escape hatch. When forward compatibility genuinely
needs one, it gets added here with a name, a type and a note saying which
version began writing it — and that edit is the documentation.

## What is NOT here

No usage or cost schema beyond `cost_usd`. The Codex app-server reports
`thread/tokenUsage/updated` with five values (total, input, cached input,
output, reasoning output), Claude reports one dollar figure, and inventing the
union would put a guess into a replay format.
"""

from __future__ import annotations

#: Stamped by the SESSION on every event: the monotonic index, the kind, the
#: timestamp, and `p`, the id of the runtime the session is talking to. A
#: producer that sets one of these is confused about who owns them — the
#: ordering and the provenance are the record's, not the producer's, and a
#: runtime that could name itself could also name somebody else.
#:
#: A record may carry no `p`. Absence means NOT RECORDED and is displayed as
#: such; it is deliberately not read as "claude" or any other default. A
#: notebook that fills in provenance it was not told is worse than one that
#: admits a gap.
RESERVED = ("i", "t", "ts", "p", "settings")

_STR = (str,)
_DICT = (dict,)
_BOOL = (bool,)
_NUM = (int, float)

#: `status.state` — the four the panel knows how to render. `policy` is the
#: only one it turns into a visible note (see `_applyStatus` in assistant.js),
#: which is why a provider inventing a fifth must not pass silently.
STATES = ("ready", "running", "idle", "policy")

#: `permission_resolved.behavior` — what the approval bar stamps into the
#: method drawer. Not a free string: it is a safety record.
BEHAVIORS = ("allow", "deny")

#: kind -> (required fields, optional fields, enums). A type of `None` in the
#: tuple means the field may also be null — which is how the SDK reports a
#: cost it does not have.
EVENTS = {
    "user": {
        "required": {"text": _STR},
        "optional": {},
    },
    "text": {
        "required": {"text": _STR},
        "optional": {},
    },
    "thinking": {
        "required": {"text": _STR},
        "optional": {},
    },
    "tool": {
        # `effectful` answers "would this have been asked about on Ask?" and is
        # stamped by the session from `agent_policy.is_effectful` — never by
        # the runtime that reported the call, which must not get to describe
        # its own shell command as harmless. OPTIONAL only for replay: a
        # record without it still replays, and the panel falls back to its
        # own list of effectful tools for that record alone.
        "required": {"name": _STR, "detail": _STR},
        "optional": {"effectful": _BOOL},
    },
    "permission": {
        "required": {"request_id": _STR, "tool": _STR, "detail": _STR},
        "optional": {},
    },
    "permission_resolved": {
        "required": {"request_id": _STR, "behavior": _STR},
        "optional": {},
        "enums": {"behavior": BEHAVIORS},
    },
    "panel": {
        "required": {"panel": _DICT},
        "optional": {},
    },
    "viewer_action": {
        # Asks the ONE browser tab actually running this notebook to mutate
        # the live viewer — a camera move, a tab switch, a selection — and
        # report back whether it actually happened. `args` already passed
        # this app's own bounds/shape validation (agent_tools.py) before this
        # event exists; what the browser still owes is checking `args`
        # against state only IT holds (does this tab id exist for THIS
        # dataset, right now) and applying the change exactly as if the user
        # had clicked it themselves.
        #
        # `dataset` — OPTIONAL, and `None` is a real, meaningful value, not
        # an omission: it is the dataset this turn's own context named when
        # the call was made (`Session.apply_viewer_action`, captured before
        # any await so it cannot itself be raced), and the browser refuses
        # to apply the action at all if the CURRENTLY open dataset no longer
        # matches it — the guard against a dataset switch landing between a
        # person clicking Allow on an Ask prompt and the browser actually
        # carrying it out. `None` means the turn never named one; nothing to
        # check against, so no refusal on this ground.
        "required": {"request_id": _STR, "tool": _STR, "args": _DICT},
        "optional": {"dataset": (str, None)},
    },
    "viewer_action_result": {
        # The browser's answer to one `viewer_action` — paired the same way
        # `permission`/`permission_resolved` are, so a replay shows both the
        # ask and its outcome rather than a request nobody ever answered.
        "required": {"request_id": _STR, "ok": _BOOL},
        "optional": {"error": (str, None)},
    },
    "status": {
        # `text` is required and may be empty: every call site passes one, and
        # a status with no text is a state change the user is never told about.
        "required": {"state": _STR, "text": _STR},
        "optional": {},
        "enums": {"state": STATES},
    },
    "error": {
        "required": {"text": _STR},
        "optional": {},
    },
    "done": {
        # Only `error` is required. A runtime that cannot report turn count,
        # duration or price omits them rather than inventing zeros — the panel
        # already hides each of the three when it is absent.
        #
        # `usage` is the same idea one level up, and it is OPAQUE ON PURPOSE.
        # Runtimes do not agree on what a turn costs and this app must not
        # pretend they do: the Claude SDK reports dollars it computed itself,
        # Codex reports token counts and no price at all. Inventing the missing
        # half — a dollar figure from a local price table — would put a number
        # in a scientific record that nobody can reconcile with a bill. So each
        # runtime puts its OWN measurements here under its own names, and the
        # panel renders pairs it does not interpret.
        #
        # THE SCOPE IS ONE TURN. This event says what one question did, so what
        # goes here is what that question used and nothing else. Account-wide
        # facts — rate-limit windows, reset timestamps, credit balances,
        # lifetime totals, usage streaks, a plan name — describe a
        # subscription rather than an analysis and must not be written into a
        # notebook. Showing them, if it is ever wanted, belongs in transient
        # status UI that persists nothing.
        #
        # Compatible in both directions: Claude fills `cost_usd` and omits
        # `usage`, a record without `usage` stays valid, and a panel that does
        # not know `usage` ignores it.
        # `interrupted` is the user pressing Stop, and it is NOT an error. A
        # turn the user ended did what it was told; recording it as a failure
        # puts a red mark in a scientific record next to a decision somebody
        # made on purpose. The two are separate fields because they are
        # separate facts: a run can be stopped cleanly, and a run can fail
        # while nobody stopped it.
        #
        # OPTIONAL, and absent on the Claude path. There, an interrupt
        # produces no `done` at all and the panel synthesises the closure
        # itself. A runtime that DOES report the end of an interrupted turn,
        # as Codex does with `turn/completed`, says so here.
        "required": {"error": _BOOL},
        "optional": {"turns": (int, None), "seconds": (int, float, None),
                     "cost_usd": (int, float, None),
                     "usage": (dict, None),
                     "interrupted": (bool, None)},
    },
}

KINDS = tuple(EVENTS)


class InvalidEvent(ValueError):
    """An event that must not reach the record.

    Carries the offending KIND separately from the reason, because the two go
    to different places: the reason to the internal log, the kind to the note
    the user gets.
    """

    def __init__(self, kind, reason: str):
        self.kind = kind
        self.reason = reason
        super().__init__(f"{kind!r}: {reason}")


def _type_name(types) -> str:
    return " or ".join("null" if t is None else t.__name__ for t in types)


def _accepts(value, types) -> bool:
    if value is None:
        return None in types
    # `isinstance(True, int)` is True, so a declared number would silently
    # accept a flag. Nothing in this vocabulary means both.
    if isinstance(value, bool) and bool not in types:
        return False
    return isinstance(value, tuple(t for t in types if t is not None))


def validate(kind, fields: dict) -> None:
    """Raise `InvalidEvent` unless `kind` + `fields` are in the contract."""
    if not isinstance(kind, str) or kind not in EVENTS:
        raise InvalidEvent(kind, f"unknown event kind; expected one of "
                                 f"{', '.join(KINDS)}")
    spec = EVENTS[kind]
    required, optional = spec["required"], spec["optional"]
    enums = spec.get("enums") or {}

    for name in RESERVED:
        if name in fields:
            raise InvalidEvent(kind, f"{name!r} is stamped by the session and "
                                     f"must not be passed by a producer")

    for name, types in required.items():
        if name not in fields:
            raise InvalidEvent(kind, f"missing required field {name!r}")
        if not _accepts(fields[name], types):
            raise InvalidEvent(
                kind, f"field {name!r} must be {_type_name(types)}, got "
                      f"{type(fields[name]).__name__}")

    for name, value in fields.items():
        if name in required:
            continue
        if name not in optional:
            raise InvalidEvent(
                kind, f"unknown field {name!r}; this vocabulary is closed — "
                      f"add it to backend/agent_events.py if it belongs")
        if not _accepts(value, optional[name]):
            raise InvalidEvent(
                kind, f"field {name!r} must be {_type_name(optional[name])}, "
                      f"got {type(value).__name__}")

    for name, allowed in enums.items():
        if name in fields and fields[name] not in allowed:
            raise InvalidEvent(
                kind, f"field {name!r} must be one of {', '.join(allowed)}; "
                      f"got {fields[name]!r}")
