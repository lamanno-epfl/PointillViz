"""The computer's own file dialog, for the import wizard.

A browser gives a page the contents of a file the person chooses, never where
the file is on disk. The import reads files where they are, so the wizard asks
the server instead: the server shows the system's file dialog and answers with
the absolute paths of the chosen files. Nothing is copied, whatever the size.

The dialog is Tk's, shown by a process of its own (`python -m
backend.filedialog`): Tk runs on its process's main thread, and the server's
request threads are not that thread. The process prints one JSON line,
{"paths": [...]} ([] when the dialog is cancelled) or {"error": "..."}.

The server side is start() / result() / cancel(): start() shows the dialog and
returns at once, and result() is asked until the dialog has closed, each time
waiting up to a few seconds for that, so a choice that takes minutes never
holds one HTTP request open that long. One dialog is open at a time; opening
another closes the first.
"""

from __future__ import annotations

import argparse
import atexit
import importlib.util
import json
import os
import subprocess
import sys
import threading
import time

# What each caller may choose: the dialog's title and its file-type filter.
# A "folder" kind opens the folder dialog instead, for a SpatialData store,
# which is a folder on disk; it chooses one folder.
KINDS = {
    "h5ad": {"title": "Choose .h5ad files",
             "types": [("AnnData", "*.h5ad"), ("All files", "*")]},
    "table": {"title": "Choose a transcripts table",
              "types": [("Tables", "*.parquet *.csv *.gz"), ("All files", "*")]},
    "store": {"title": "Choose a SpatialData .zarr store", "folder": True},
}

# A dialog left open this long is closed, and reads as cancelled.
TIMEOUT_S = 30 * 60

# Systems on which Tk draws through an X server, and so needs DISPLAY.
_X11_PLATFORMS = ("linux", "freebsd", "openbsd", "netbsd", "sunos")

_LOCK = threading.Lock()
# Notified whenever the latest dialog changes or closes.
_CHANGED = threading.Condition(_LOCK)
# id: the latest dialog; proc: its process while it is open; closing: the id
# whose process cancel() is ending; result: the latest dialog's answer once it
# has closed; last_dir: where the next dialog starts.
_STATE = {"id": 0, "proc": None, "closing": None, "result": None, "last_dir": None}


def available() -> tuple[bool, str]:
    """Can this server show a file dialog at all? (ok, why not)."""
    if importlib.util.find_spec("_tkinter") is None:
        return False, "This server's Python has no Tk, so it cannot show a file dialog."
    if sys.platform.startswith(_X11_PLATFORMS) and not os.environ.get("DISPLAY"):
        return False, "This server has no screen to show a file dialog on."
    return True, ""


def command(kind: str, multiple: bool, initialdir: str) -> list[str]:
    """The dialog process's command line."""
    argv = [sys.executable, "-m", "backend.filedialog", "--kind", kind]
    if multiple:
        argv.append("--multiple")
    if initialdir:
        argv += ["--initialdir", initialdir]
    return argv


def start(kind: str, multiple: bool, cwd: str) -> int:
    """Show the dialog; return its id at once. A dialog still open is closed
    first. Raises OSError when the process cannot start."""
    if kind not in KINDS:
        raise ValueError(f"kind must be one of: {', '.join(sorted(KINDS))}")
    cancel()
    with _LOCK:
        first_dir = _STATE["last_dir"]
        if not (first_dir and os.path.isdir(first_dir)):
            first_dir = os.path.expanduser("~")
        # The process shows the dialog and nothing else: no console window of its own.
        proc = subprocess.Popen(command(kind, multiple, first_dir), cwd=cwd,
                                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, text=True,
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        _STATE["id"] += 1
        did = _STATE["id"]
        _STATE.update(proc=proc, result=None)
        _CHANGED.notify_all()
    threading.Thread(target=_wait, args=(did, proc), name="pv-file-dialog", daemon=True).start()
    return did


def _wait(did: int, proc: subprocess.Popen) -> None:
    timed_out = False
    try:
        out, err = proc.communicate(timeout=TIMEOUT_S)
    except subprocess.TimeoutExpired:
        timed_out = True
        proc.kill()
        out, err = proc.communicate()
    with _LOCK:
        closed = timed_out or _STATE["closing"] == did
        if closed:
            result = {"state": "cancelled"}
        else:
            result = _reading(out, err, proc.returncode)
        if result.get("paths"):
            _STATE["last_dir"] = os.path.dirname(result["paths"][0])
        if _STATE["closing"] == did:
            _STATE["closing"] = None
        if _STATE["id"] == did:
            _STATE.update(proc=None, result=result)
        _CHANGED.notify_all()


def _reading(out: str, err: str, code: int) -> dict:
    """The dialog process's answer as a result()."""
    reply = None
    for line in reversed((out or "").splitlines()):
        try:
            reply = json.loads(line)
            break
        except ValueError:
            continue
    if not isinstance(reply, dict):
        last = (err or "").strip().splitlines()
        return {"state": "failed", "error": last[-1] if last else f"the dialog process ended with code {code}"}
    if reply.get("error"):
        return {"state": "failed", "error": str(reply["error"])}
    paths = [p for p in reply.get("paths") or [] if isinstance(p, str) and os.path.isabs(p)]
    if not paths:
        return {"state": "cancelled"}
    return {"state": "done", "paths": paths}


def result(did: int, wait: float = 0.0) -> dict:
    """{"state": "open"} while dialog `did` is open; once it has closed,
    {"state": "done", "paths": [...]}, {"state": "cancelled"} or
    {"state": "failed", "error": ...}; {"state": "gone"} for an id that a
    newer dialog has replaced. While the dialog is open, waits up to `wait`
    seconds for it to close before answering "open"."""
    end = time.monotonic() + max(0.0, wait)
    with _CHANGED:
        while did == _STATE["id"] and _STATE["proc"] is not None:
            left = end - time.monotonic()
            if left <= 0:
                return {"state": "open"}
            _CHANGED.wait(left)
        if did != _STATE["id"]:
            return {"state": "gone"}
        return _STATE["result"] or {"state": "gone"}


def cancel(did: int | None = None) -> bool:
    """Close the open dialog (only if it is `did`, when given). True if one was open."""
    with _LOCK:
        proc = _STATE["proc"]
        if proc is None or (did is not None and did != _STATE["id"]):
            return False
        _STATE["closing"] = _STATE["id"]
    try:
        proc.terminate()
    except OSError:
        pass
    return True


atexit.register(cancel)


# ---- the dialog process ------------------------------------------------------

def _show(kind: str, multiple: bool, initialdir: str) -> list[str]:
    import tkinter
    from tkinter import filedialog

    root = tkinter.Tk()
    root.withdraw()
    # The dialog belongs to a hidden window kept above all others, so it opens
    # in front of the browser that asked for it.
    root.attributes("-topmost", True)
    spec = KINDS[kind]
    opts = {"parent": root, "title": spec["title"]}
    if initialdir:
        opts["initialdir"] = initialdir
    try:
        if spec.get("folder"):
            one = filedialog.askdirectory(mustexist=True, **opts)
            got = (one,) if one else ()
        elif multiple:
            got = filedialog.askopenfilenames(filetypes=spec["types"], **opts)
        else:
            one = filedialog.askopenfilename(filetypes=spec["types"], **opts)
            got = (one,) if one else ()
        # A cancelled dialog can answer with an empty string instead of a tuple.
        if isinstance(got, str):
            got = root.tk.splitlist(got)
    finally:
        root.destroy()
    # Tk's paths are absolute and use "/" as the separator; they go on as they are.
    return [str(p) for p in got if p]


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(
        description="Show the system's file dialog and print the chosen paths as one JSON line.")
    ap.add_argument("--kind", choices=sorted(KINDS), required=True)
    ap.add_argument("--multiple", action="store_true")
    ap.add_argument("--initialdir", default="")
    a = ap.parse_args(argv)
    try:
        reply = {"paths": _show(a.kind, a.multiple, a.initialdir)}
    except Exception as e:  # tkinter.TclError when there is no screen to show it on
        reply = {"error": str(e) or type(e).__name__}
    sys.stdout.write(json.dumps(reply) + "\n")
    sys.stdout.flush()
    return 0


if __name__ == "__main__":
    sys.exit(main())
