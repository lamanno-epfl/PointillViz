"""
Renaming a converted dataset: the home page's edit icon.

A dataset's NAME is its identity on disk and on the wire: the folder
datasets/<name>/, `name` in its meta.json, its entry in datasets/manifest.json
and every URL the viewer builds (/datasets/<name>/...). Its TITLE is free text
for people. A rename sets the title to what the person typed (`clean_title`)
and the name to a folder-safe id made from it (`new_id_for`), and changes all of
those places as ONE step: an error or a crash part-way never leaves a
half-renamed dataset.

How it stays one step. Before the first change a journal,
datasets/.rename-journal.json, is written atomically. It holds everything
needed to go either way: both names, the title, and the bytes of meta.json and
of the manifest before AND after. Then the folder is renamed (one os.rename on
one filesystem), meta.json and the manifest are rewritten atomically, the
derived files below are brought along, and the journal is removed; that removal
is the commit. An exception before it undoes every step that ran, restoring the
two files byte for byte, and re-raises. `recover()`, which the server calls
before it answers anything, settles a journal a crash left behind: once the
folder already carries the new name the rename is finished, otherwise it is
undone. Only one rename runs at a time (there is one journal), and the caller's
`lock` is held around all of it.

Everything else on disk that knows the name, and what a rename does to it:
  * meta.schema_input.name/title: LEFT AS THEY ARE. schema_input is the
    verbatim record of what the import wizard sent (convert.py, atlas.py);
    nothing reads it to find a dataset (only its `genes` block is read, by
    qccards.js), and rewriting it would falsify that record.
  * plinth/plinth.json (the home Showcase's assets) carries name and title, and
    its freshness fingerprint covers meta.json's size and mtime. Rewriting
    meta.json therefore makes it stale, and the Showcase, which is on screen
    right where the rename happens, would rebuild every asset for a change no
    asset depends on. When the assets were fresh before the rename, the
    sidecar's name, title and fingerprint are updated in place; otherwise it is
    left stale and rebuilds as it would anyway.
  * community_cache/ (UMAP Communities) keys every result on sha1(dataset
    name, embedding, the embedding file's stat, preset, version) and stores the
    name in the result, so a rename would turn every result into a miss and an
    HDBSCAN re-run. Each entry whose old key can be re-derived from the files
    on disk is moved to its key under the new name, together with the marker-
    gene results in de_cache/ that are keyed on it. An entry that cannot be
    re-derived is left alone: under the new name it is a miss, never a wrong
    hit.
  * Moved with the folder and otherwise untouched, because nothing in them
    keys on the name: the coloc/de/moran/lr/multiomics caches and the SDK's
    plugin_cache (keys are parameters and file stats); thumbnail.png/.json,
    qc.json and view-previews/status.json (no name; their fingerprints, the
    mtimes of cells.bin and qc.json, survive a folder rename); an atlas's
    sections/<id>/ shards (section.json's `covariates.dataset` is a column of
    the source data, not this id); every path in meta.json is relative.
Steps that touch derived files are best effort: a failure there costs a cache
miss or a Showcase rebuild, never the rename.

Outside the dataset folder: Assistant run records (runs/<session>/) and the
server's in-memory tables key on the name too. Those are the server's to
re-key (backend/serve.py, the rename route), as is the alias kept below that
lets the old name keep answering for the rest of the server's run.
"""

from __future__ import annotations

import base64
import contextlib
import errno
import json
import os
import re
import sys
import threading
import time
import unicodedata
import uuid

#: The journal of the rename in progress, in the datasets folder itself: it has
#: to sit on the same filesystem as the folders it describes, and it has to
#: survive the dataset folder moving. The leading dot keeps it out of every
#: listing of datasets (serve._adopt_unlisted skips dot names).
JOURNAL = ".rename-journal.json"
JOURNAL_VERSION = 1

TITLE_MAX = 200
ID_MAX = 120

_UNSAFE_RUN = re.compile(r"[^A-Za-z0-9_.-]+")
_HEX40 = re.compile(r"[0-9a-f]{40}")
_TMP_RE = re.compile(r"^\..+\.rename-[0-9a-f]{8}\.tmp$")


class RenameError(Exception):
    """A rename refused, in one plain sentence the page can show as it is.

    `reason` is "invalid" (400), "missing" (404), "taken" or "busy" (409); the
    HTTP status is `status`. Raised before anything on disk has changed, or
    after every change has been undone."""

    STATUS = {"invalid": 400, "missing": 404, "taken": 409, "busy": 409}

    def __init__(self, message: str, reason: str):
        if reason not in self.STATUS:
            raise ValueError(f"unknown rename refusal {reason!r}")
        super().__init__(message)
        self.reason = reason

    @property
    def status(self) -> int:
        return self.STATUS[self.reason]


# ---------------------------------------------------------------------------
# The title and the id
# ---------------------------------------------------------------------------

def clean_title(title) -> str:
    """The title as it will be stored: trimmed, every inner run of whitespace
    one space, 1 to 200 characters, no control characters.

    Whitespace is collapsed BEFORE control characters are refused, so a tab or
    a line break pasted into the field becomes a space rather than an error;
    what is left to refuse is the invisible rest (NUL, escape, DEL ...).
    Surrogates are refused with them: a lone one is not a character and cannot
    be written as UTF-8."""
    if not isinstance(title, str):
        raise RenameError("Type a name for the dataset.", "invalid")
    text = " ".join(title.split())
    if not text:
        raise RenameError("Type a name for the dataset.", "invalid")
    if any(unicodedata.category(ch) in ("Cc", "Cs") for ch in text):
        raise RenameError("A dataset name cannot contain control characters.", "invalid")
    if len(text) > TITLE_MAX:
        raise RenameError(f"A dataset name can be at most {TITLE_MAX} characters long.",
                          "invalid")
    return text


def new_id_for(title) -> str:
    """The dataset id (folder name, meta.name, manifest name, URLs) for a title.

    convert._safe_name's rule without its "dataset" fallback: every run of
    characters outside [A-Za-z0-9_.-] becomes "_", and leading and trailing
    "_" are dropped. A fallback would give every unusable title the same id,
    so an empty id is refused instead. Also refused: an id starting with "."
    (hidden, and "." / ".." are not folders one can own), one over 120
    characters, and manifest.json, whose name the datasets folder already
    uses. That last check ignores case because on macOS and Windows
    "Manifest.json" is the same file."""
    ident = _UNSAFE_RUN.sub("_", clean_title(title)).strip("_")
    if not ident:
        raise RenameError("A dataset name needs at least one letter (A to Z) or digit.",
                          "invalid")
    if ident.startswith("."):
        raise RenameError("A dataset name cannot start with a dot.", "invalid")
    if len(ident) > ID_MAX:
        raise RenameError(f"This name is too long: its folder name would be over "
                          f"{ID_MAX} characters.", "invalid")
    if ident.lower() == "manifest.json":
        raise RenameError("That name is reserved for the list of datasets; choose another.",
                          "invalid")
    return ident


# ---------------------------------------------------------------------------
# The rename
# ---------------------------------------------------------------------------

#: One rename at a time in this process, whatever the caller's lock is: there
#: is one journal, and a second rename would overwrite the first one's.
_LOCK = threading.Lock()


def _checkpoint(step: str) -> None:
    """Called between the steps of a rename. Does nothing: it is the seam
    where a process can be stopped dead at each step, to see what recover()
    makes of it."""


def _log_stderr(line: str) -> None:
    sys.stderr.write(f"[rename] {line}\n")


def rename_dataset(datasets_dir, old, title, *, lock=None, log=None) -> dict:
    """Rename dataset `old` to the id made from `title`, and set its title.

    Returns {"old", "name", "title"}. Same id as now: only the title changes
    (meta.title and the manifest's title). An id differing only in case is
    allowed, through a temporary name, so that it also works where the
    filesystem ignores case. Raises RenameError for a refusal (nothing
    changed), and re-raises anything else after undoing every step that ran.

    `lock` is an optional context manager held for the whole operation (the
    server passes one that holds its manifest lock and the dataset's lock).
    `log` receives one line per notable event (default: stderr)."""
    log = log or _log_stderr
    title = clean_title(title)
    new = new_id_for(title)
    if not _is_plain_name(old):
        raise RenameError(f"There is no dataset named {old!r}.", "missing")
    datasets_dir = os.path.abspath(datasets_dir)
    with (lock if lock is not None else contextlib.nullcontext()), _LOCK:
        if os.path.lexists(os.path.join(datasets_dir, JOURNAL)):
            # A rename whose undo failed, or one a crash interrupted while
            # recover() has not run yet. Its journal is about to be reused, so
            # it is settled first, the same way the server's start would.
            try:
                _recover_locked(datasets_dir, log)
            except Exception as exc:                            # noqa: BLE001
                log(f"an earlier rename could not be settled: {exc}")
                raise RenameError("An earlier rename did not finish and could not be "
                                  "completed; restart PointillViz and try again.", "busy")
        return _rename_locked(datasets_dir, old, title, new, log)


def _rename_locked(datasets_dir: str, old: str, title: str, new: str, log) -> dict:
    try:
        listing = os.listdir(datasets_dir)
    except OSError:
        raise RenameError(f"There is no dataset named {old!r}.", "missing")
    old_dir = os.path.join(datasets_dir, old)
    meta_path = os.path.join(old_dir, "meta.json")
    # In the listing by its exact spelling, not just isfile(): where the
    # filesystem ignores case, "SAMPLE/meta.json" opens sample's, and
    # renaming under the wrong spelling would leave its manifest entry behind.
    if old not in listing or not os.path.isfile(meta_path):
        raise RenameError(f"There is no dataset named {old!r}.", "missing")
    if os.path.islink(old_dir):
        # A link to a folder kept elsewhere (a converted store shared between
        # installs): renaming the link and writing the new name into the
        # shared meta.json would rename it under every other install's folder.
        raise RenameError("This dataset's folder is a link to a folder elsewhere, so it "
                          "cannot be renamed here.", "invalid")

    meta_before = _read(meta_path)
    try:
        meta = json.loads(meta_before)
        if not isinstance(meta, dict):
            raise ValueError("not an object")
    except ValueError:
        raise RuntimeError("This dataset's meta.json cannot be read, so it was not renamed.")
    manifest_path = os.path.join(datasets_dir, "manifest.json")
    manifest_before = _read(manifest_path) if os.path.isfile(manifest_path) else None
    manifest = None
    if manifest_before is not None:
        try:
            manifest = json.loads(manifest_before)
            if not isinstance(manifest, dict) or not isinstance(manifest.get("datasets", []), list):
                raise ValueError("not a manifest")
        except ValueError:
            raise RuntimeError("The list of datasets (manifest.json) cannot be read, so "
                               "nothing was renamed.")

    if new != old:
        _check_free(listing, manifest, old, new)

    entries = [e for e in (manifest or {}).get("datasets", [])
               if isinstance(e, dict) and e.get("name") == old]
    if new == old and meta.get("title") == title and all(e.get("title") == title for e in entries):
        return {"old": old, "name": new, "title": title}        # nothing to change

    meta_after = _dump_meta(_meta_with(meta, new, title))
    # No manifest entry for the dataset (a folder copied in, not listed yet):
    # the manifest is left as it is, and the server adopts the renamed folder
    # from its meta.json the next time it lists datasets.
    manifest_after = (_dump_manifest(_manifest_renamed(manifest, old, new, title))
                      if entries else None)
    case_only = new != old and new.lower() == old.lower()
    journal = {
        "pointillviz_rename": JOURNAL_VERSION,
        "old": old, "new": new, "title": title,
        "tmp": f".rename-{uuid.uuid4().hex[:12]}" if case_only else None,
        "plinth_fresh": _plinth_fresh(old_dir),
        "meta_before": _b64(meta_before), "meta_after": _b64(meta_after),
        "meta_mtime_ns": os.stat(meta_path).st_mtime_ns,
        "manifest_before": _b64(manifest_before), "manifest_after": _b64(manifest_after),
        "started": time.strftime("%Y-%m-%dT%H:%M:%S"),
    }
    jpath = os.path.join(datasets_dir, JOURNAL)
    _write_atomic(jpath, json.dumps(journal).encode("utf-8"))
    _checkpoint("journal")
    # Where the folder is and whether an empty claim of ours stands, kept as
    # the steps run: the undo below acts on what THIS call did, never on what
    # merely looks like it on disk (a folder someone else made at the new name
    # is exactly what a failed claim means).
    state = {"where": "old", "claimed": False}
    try:
        if new != old:
            _move_folder(datasets_dir, old, new, journal["tmp"], state)
        _checkpoint("moved")
        _write_atomic(os.path.join(datasets_dir, new, "meta.json"), meta_after)
        _checkpoint("meta")
        if manifest_after is not None:
            _write_atomic(manifest_path, manifest_after)
        _checkpoint("manifest")
    except BaseException:
        try:
            _roll_back(datasets_dir, journal, state)
        except BaseException as undo_exc:                       # noqa: BLE001
            # The journal stays: recover() finishes the job at the next start,
            # and the next rename settles it first.
            log(f"{old} -> {new}: undoing a failed rename did not complete "
                f"({type(undo_exc).__name__}: {undo_exc}); left for recover()")
        raise
    _post_commit(datasets_dir, journal, log)
    _checkpoint("post")
    try:
        _remove(jpath)
    except OSError as exc:
        # Renamed all the same. A journal left behind is finished again
        # (a no-op by now) by the next recover() or rename.
        log(f"{new}: the rename journal could not be removed ({exc})")
    _fsync_dir(datasets_dir)
    _checkpoint("committed")
    return {"old": old, "name": new, "title": title}


def _check_free(listing: list, manifest, old: str, new: str) -> None:
    """Refuse an id another dataset already has, ignoring case.

    Ignoring case because "Sample" and "sample" are one folder on macOS and
    Windows, the rule convert.reserve_unique_dataset_name already follows.
    Every entry of the folder counts, a stray file too (no folder can be made
    beside it), and every manifest entry, one whose folder is gone too: the
    home page still offers it. Dot names are skipped: an id never starts with
    a dot."""
    want = new.lower()
    for nm in listing:
        if nm != old and not nm.startswith(".") and nm.lower() == want:
            raise RenameError(f"Another dataset is already called {nm!r}.", "taken")
    for e in (manifest or {}).get("datasets", []):
        nm = e.get("name") if isinstance(e, dict) else None
        if isinstance(nm, str) and nm != old and nm.lower() == want:
            raise RenameError(f"Another dataset is already called {nm!r}.", "taken")


def _move_folder(datasets_dir: str, old: str, new: str, tmp, state: dict) -> None:
    src = os.path.join(datasets_dir, old)
    dst = os.path.join(datasets_dir, new)
    try:
        if tmp:
            # Case only: where the filesystem ignores case, `new` IS `old`, so a
            # direct rename may do nothing at all. Through a third name it
            # works on every filesystem.
            os.rename(src, os.path.join(datasets_dir, tmp))
            state["where"] = "tmp"
            _checkpoint("tmp")
            os.rename(os.path.join(datasets_dir, tmp), dst)
            state["where"] = "new"
        else:
            # Claim the name first. mkdir fails if anything has it (another
            # import reserves its folder the same way), which closes the gap
            # between the check above and the rename: rename() replaces an
            # EMPTY folder silently, so without the claim a folder made in that
            # gap would be swallowed, or, filled, receive our dataset.
            try:
                os.mkdir(dst)
            except FileExistsError:
                raise RenameError(f"Another dataset is already called {new!r}.", "taken")
            state["claimed"] = True
            _checkpoint("claimed")
            try:
                os.rename(src, dst)
            except FileExistsError:
                if os.name != "nt":
                    raise
                os.rmdir(dst)             # Windows does not move onto an empty folder
                os.rename(src, dst)
            state.update(where="new", claimed=False)   # the claim is the dataset now
    except OSError as exc:
        if exc.errno == errno.EXDEV:
            raise RenameError("This dataset's folder is on another disk than the datasets "
                              "folder, so it cannot be renamed in place.", "invalid")
        raise
    _fsync_dir(datasets_dir)


# ---------------------------------------------------------------------------
# Undo, finish, recover
# ---------------------------------------------------------------------------

def recover(datasets_dir, log=print) -> list:
    """Finish or undo a rename a crash interrupted, from its journal and what
    is on disk. Call it before the server answers anything. Idempotent: with
    no journal it does nothing and returns [].

    Returns one record per journal settled: {"old", "name", "title",
    "outcome"}, outcome "finished" (the folder already had the new name),
    "undone" (it had not; everything is as before the rename), "abandoned"
    (neither folder exists any more; only the journal is dropped) or
    "unreadable" (the journal was set aside, untouched, as
    .rename-journal.json.unreadable-<time>)."""
    datasets_dir = os.path.abspath(datasets_dir)
    with _LOCK:
        return _recover_locked(datasets_dir, log or _log_stderr)


def _recover_locked(datasets_dir: str, log) -> list:
    jpath = os.path.join(datasets_dir, JOURNAL)
    if not os.path.lexists(jpath):
        return []
    try:
        j = json.loads(_read(jpath))
        if not isinstance(j, dict) or j.get("pointillviz_rename") != JOURNAL_VERSION:
            raise ValueError("unknown journal version")
        if not (_is_plain_name(j.get("old")) and _is_plain_name(j.get("new"))
                and isinstance(j.get("title"), str)):
            raise ValueError("bad names")
        tmp = j.get("tmp")
        if tmp is not None and not (_is_plain_name(tmp) and tmp.startswith(".rename-")):
            raise ValueError("bad temporary name")
        for k in ("meta_before", "meta_after", "manifest_before", "manifest_after"):
            _b64d(j.get(k))
        if j["meta_before"] is None or j["meta_after"] is None:
            raise ValueError("no meta.json bytes")
    except (OSError, ValueError, KeyError, TypeError) as exc:
        # Never guessed at: a journal written by this module is complete
        # (written atomically), so one that does not parse did not come from a
        # rename, and acting on it could move the wrong folder.
        aside = f"{jpath}.unreadable-{time.strftime('%Y%m%dT%H%M%S')}"
        os.replace(jpath, aside)
        log(f"rename journal could not be read ({exc}); set aside as {os.path.basename(aside)}")
        return [{"old": None, "name": None, "title": None, "outcome": "unreadable"}]

    old, new, tmp = j["old"], j["new"], j.get("tmp")
    meta_before, meta_after = _b64d(j["meta_before"]), _b64d(j["meta_after"])
    listing = os.listdir(datasets_dir)

    def ours(name):
        # Our folder, wherever it is, holds meta.json exactly as the journal
        # knew it (before) or as the rename wrote it (after): both writes are
        # atomic. A folder at the new name with anything else in it is not ours.
        if not name or name not in listing:
            return False
        return _read_or_none(os.path.join(datasets_dir, name, "meta.json")) in (meta_before, meta_after)

    at_old, at_new, at_tmp = ours(old), new != old and ours(new), ours(tmp)
    # The rename counts as done once the folder carries the new name: from
    # there, finishing is two small writes the journal already holds, while
    # undoing would move the folder a second time. Before it, nothing has
    # changed but the folder's own name, so it is undone.
    if new == old or (at_new and not at_old):
        _roll_forward(datasets_dir, j, log)
        outcome = "finished"
    elif at_old or at_tmp:
        claim = os.path.join(datasets_dir, new)
        claimed = (tmp is None and new != old and new in listing and os.path.isdir(claim)
                   and not os.path.islink(claim) and not os.listdir(claim))
        _roll_back(datasets_dir, j, {"where": "tmp" if at_tmp and not at_old else "old",
                                     "claimed": claimed})
        outcome = "undone"
    else:
        _remove(jpath)
        outcome = "abandoned"
    _sweep_tmp(datasets_dir, [old, new])
    log({"finished": f"finished renaming {old} to {new}",
         "undone": f"undid the unfinished rename of {old} to {new}",
         "abandoned": f"dropped the journal of a rename of {old} to {new}: neither "
                      "folder exists"}[outcome])
    return [{"old": old, "name": new if outcome == "finished" else old,
             "title": j["title"], "outcome": outcome}]


def _roll_back(datasets_dir: str, j: dict, state: dict) -> None:
    """Put everything back as the journal found it, then drop the journal.

    `state` says where the folder is ("old", "tmp" or "new") and whether an
    empty claim of ours stands at the new name: the in-process undo passes
    what its own steps did, recover() what it verified on disk. A file is
    restored to its exact old bytes when it holds exactly what the rename
    wrote; when it holds something else (another writer got in between), only
    the name and title are put back, so that writer's change survives. Safe to
    run again on what it leaves."""
    old, new, tmp = j["old"], j["new"], j.get("tmp")
    meta_before, meta_after = _b64d(j["meta_before"]), _b64d(j["meta_after"])
    old_title = json.loads(meta_before).get("title")

    man_before, man_after = _b64d(j.get("manifest_before")), _b64d(j.get("manifest_after"))
    manifest_path = os.path.join(datasets_dir, "manifest.json")
    if man_after is not None:
        cur = _read_or_none(manifest_path)
        if cur == man_after:
            _write_atomic(manifest_path, man_before)
        elif cur is not None and cur != man_before:
            original = next((e for e in json.loads(man_before).get("datasets", [])
                             if isinstance(e, dict) and e.get("name") == old), None)
            _patch_manifest(manifest_path, new, old, original)

    where = state.get("where") or "old"
    here = {"old": old, "tmp": tmp, "new": new}[where]
    _restore_meta(os.path.join(datasets_dir, here, "meta.json"),
                  meta_before, meta_after, old, old_title, j.get("meta_mtime_ns"))
    if where == "new" and new != old:
        if tmp:
            os.rename(os.path.join(datasets_dir, new), os.path.join(datasets_dir, tmp))
            where = "tmp"
        else:
            os.rename(os.path.join(datasets_dir, new), os.path.join(datasets_dir, old))
    if where == "tmp":
        os.rename(os.path.join(datasets_dir, tmp), os.path.join(datasets_dir, old))
    if state.get("claimed"):
        # The empty folder that claimed the new name, if the rename got that
        # far and no further. rmdir refuses a folder with anything in it.
        try:
            os.rmdir(os.path.join(datasets_dir, new))
        except OSError:
            pass
    _fsync_dir(datasets_dir)
    _remove(os.path.join(datasets_dir, JOURNAL))


def _roll_forward(datasets_dir: str, j: dict, log) -> None:
    """Finish a rename whose folder already carries the new name: meta.json
    and the manifest to what the journal says they become, the derived files
    after them, and the journal dropped. Harmless to run twice."""
    old, new, title = j["old"], j["new"], j["title"]
    meta_before, meta_after = _b64d(j["meta_before"]), _b64d(j["meta_after"])
    meta_path = os.path.join(datasets_dir, new, "meta.json")
    cur = _read(meta_path)
    if cur == meta_before:
        _write_atomic(meta_path, meta_after)
    elif cur != meta_after:
        meta = json.loads(cur)
        _write_atomic(meta_path, _dump_meta(_meta_with(meta, new, title)))

    man_before, man_after = _b64d(j.get("manifest_before")), _b64d(j.get("manifest_after"))
    manifest_path = os.path.join(datasets_dir, "manifest.json")
    if man_after is not None:
        cur = _read_or_none(manifest_path)
        if cur == man_before:
            _write_atomic(manifest_path, man_after)
        elif cur is not None and cur != man_after:
            entry = next((e for e in json.loads(man_after).get("datasets", [])
                          if isinstance(e, dict) and e.get("name") == new), None)
            _patch_manifest(manifest_path, old, new, entry)
    _post_commit(datasets_dir, j, log)
    _fsync_dir(datasets_dir)
    _remove(os.path.join(datasets_dir, JOURNAL))


def _restore_meta(path: str, before: bytes, after: bytes, name: str, title,
                  mtime_ns=None) -> None:
    cur = _read_or_none(path)
    if cur is None or cur == before:
        return
    if cur == after:
        _write_atomic(path, before)
        # The old mtime too: the bytes ARE the old file, and what keys on
        # meta.json's (size, mtime) (the Showcase's freshness, plinth.py) has
        # no reason to rebuild after a rename that did not happen.
        if isinstance(mtime_ns, int):
            try:
                st = os.stat(path)
                os.utime(path, ns=(st.st_atime_ns, mtime_ns))
            except OSError:
                pass
        return
    meta = json.loads(cur)
    if meta.get("name") != name or meta.get("title") != title:
        meta = _meta_with(meta, name, title)
        _write_atomic(path, _dump_meta(meta))


def _patch_manifest(path: str, from_name: str, to_name: str, entry) -> None:
    """Swap entry `from_name` for `entry` (named `to_name`) in the manifest as
    it is NOW, keeping every other change made to it since the journal was
    written. Only when `to_name` is not listed already."""
    try:
        data = json.loads(_read(path))
    except (OSError, ValueError):
        return
    items = data.get("datasets") if isinstance(data, dict) else None
    if not isinstance(items, list) or entry is None:
        return
    names = [e.get("name") for e in items if isinstance(e, dict)]
    if from_name not in names or to_name in names:
        return
    data["datasets"] = sorted([e for e in items if not (isinstance(e, dict)
                                                        and e.get("name") == from_name)]
                              + [entry], key=_entry_sort_key)
    _write_atomic(path, _dump_manifest(data))


# ---------------------------------------------------------------------------
# The derived files (best effort; see the module docstring)
# ---------------------------------------------------------------------------

def _post_commit(datasets_dir: str, j: dict, log) -> None:
    new_dir = os.path.join(datasets_dir, j["new"])
    if j.get("plinth_fresh"):
        try:
            _refresh_plinth(new_dir, j["new"], j["title"])
        except Exception as exc:                                # noqa: BLE001
            log(f"{j['new']}: the Showcase assets were not carried over "
                f"({type(exc).__name__}: {exc}); they rebuild on the next visit")
    if j["new"] != j["old"]:
        try:
            _rekey_communities(new_dir, j["old"], j["new"], log)
        except Exception as exc:                                # noqa: BLE001
            log(f"{j['new']}: UMAP Communities results were not carried over "
                f"({type(exc).__name__}: {exc}); they are recomputed when asked for")


def _plinth_fresh(ddir: str):
    """Were the Showcase assets current before the rename? None when they
    cannot be judged (no numpy here: backend.plinth needs it)."""
    if not os.path.isfile(os.path.join(ddir, "plinth", "plinth.json")):
        return False
    try:
        from backend import plinth
    except Exception:                                           # noqa: BLE001
        return None
    try:
        return bool(plinth.status(ddir)["fresh"])
    except Exception:                                           # noqa: BLE001
        return False


def _refresh_plinth(ddir: str, name: str, title: str) -> None:
    """Carry fresh Showcase assets over the rename: the sidecar's name and
    title, and its fingerprint recomputed by plinth's own function now that
    meta.json is final. Valid because the rename changed nothing any asset is
    drawn from (meta.json's name and title only; the cells and the palette are
    untouched)."""
    from backend import plinth
    side = plinth.read_sidecar(ddir)
    if not side:
        return
    side = dict(side, name=name, title=title, fingerprint=plinth.fingerprint(ddir))
    _write_atomic(os.path.join(plinth.asset_dir(ddir), plinth.SIDECAR),
                  json.dumps(side, separators=(",", ":")).encode("utf-8"))


def _rekey_communities(ddir: str, old: str, new: str, log) -> int:
    """Move each UMAP Communities result to its key under the new name.

    The key is re-derived with backend/communities.py's own functions from the
    embedding file's stat, and an entry is moved only when its CURRENT key
    under the old name is exactly its file name: an entry that is stale, or
    that a later change to the key recipe no longer matches, is left as it is.
    Order within an entry: the per-cell arrays first, then the summary (the
    summary is the entry's "complete" marker, communities._write_cache), then
    the old summary goes; a crash in between leaves two misses, never a wrong
    hit. Returns how many entries moved."""
    cdir = os.path.join(ddir, "community_cache")
    try:
        stems = sorted(n[:-5] for n in os.listdir(cdir)
                       if n.endswith(".json") and _HEX40.fullmatch(n[:-5]))
    except OSError:
        return 0
    if not stems:
        return 0
    from backend import communities as C
    with open(os.path.join(ddir, "meta.json"), "r", encoding="utf-8") as f:
        meta = json.load(f)
    moved = 0
    for stem in stems:
        jpath = os.path.join(cdir, f"{stem}.json")
        try:
            with open(jpath, "r", encoding="utf-8") as f:
                summary = json.load(f)
        except (OSError, ValueError):
            continue
        if not isinstance(summary, dict) or summary.get("dataset") != old \
                or summary.get("key") != stem:
            continue
        new_key = _community_key_under(C, ddir, meta, summary, stem, old, new)
        if new_key is None:
            continue
        old_bin = os.path.join(cdir, f"{stem}.bin")
        new_json = os.path.join(cdir, f"{new_key}.json")
        new_bin = os.path.join(cdir, f"{new_key}.bin")
        if not os.path.exists(new_json):
            if os.path.exists(old_bin):
                os.replace(old_bin, new_bin)
            _write_atomic(new_json, json.dumps(dict(summary, key=new_key, dataset=new))
                          .encode("utf-8"))
        for p in (jpath, old_bin):
            _remove(p)
        _rekey_community_markers(C, ddir, stem, new_key, summary)
        moved += 1
    if moved:
        log(f"{new}: {moved} UMAP Communities result(s) carried over")
    return moved


def _community_key_under(C, ddir: str, meta: dict, summary: dict, stem: str,
                         old: str, new: str):
    """The entry's key under `new`, or None when its key under `old` cannot be
    reproduced from the files on disk."""
    emb, detail = summary.get("embedding"), summary.get("detail")
    if not isinstance(emb, str) or not isinstance(detail, str):
        return None
    m_old, m_new = dict(meta, name=old), dict(meta, name=new)
    bodies = [{}]
    if meta.get("atlas"):
        # An atlas result is over exactly one composed section (the endpoint
        # refuses more), and its fingerprint names that section and its cell
        # count, which the summary records as n_cells. One candidate per
        # section; only the one the key was made from reproduces it.
        n = int(summary.get("n_cells") or 0)
        bodies = [{"atlas_composition": [{"section_id": s.get("section_id"), "count": n}]}
                  for s in (meta.get("sections") or []) if s.get("section_id") is not None]
    for body in bodies:
        try:
            fp = C._fingerprint(ddir, m_old, emb, body)
            if C._cache_key(m_old, emb, fp, detail) == stem:
                return C._cache_key(m_new, emb, fp, detail)
        except Exception:                                       # noqa: BLE001
            continue
    return None


def _rekey_community_markers(C, ddir: str, old_key: str, new_key: str, summary: dict) -> None:
    """Marker genes of a community (de_cache/) are keyed on the community
    result's key, so they follow it. The parameters are the ones
    communities.community_diffexp hashes, for every community and the
    Unassigned group; if that recipe ever changes, nothing here matches and
    those results are recomputed when asked for."""
    from backend import diffexp as D
    n = int(summary.get("n_communities") or 0)

    def path_for(key, cid):
        params = {"field": "__umap_community__", "group_a": f"{key}:{cid}",
                  "group_b": "rest", "method": "wilcoxon", "section_filter": None,
                  "version": (D.CACHE_VERSION, C.CACHE_VERSION)}
        return D._cache_paths(ddir, D._param_hash(params))

    for cid in [C.LABEL_NOISE] + list(range(n)):
        src, dst = path_for(old_key, cid), path_for(new_key, cid)
        if os.path.isfile(src) and not os.path.exists(dst):
            os.replace(src, dst)


# ---------------------------------------------------------------------------
# The old name keeps answering (for the rest of the server's run)
# ---------------------------------------------------------------------------
# A page opened before the rename still asks for /datasets/<old>/... and still
# posts {"dataset": "<old>"}. The server resolves those names here: old -> new,
# for as long as no dataset of the old name exists. A real dataset of that name
# always wins and drops the alias. Every alias points at a CURRENT name: when a
# dataset is renamed again, its older names are moved to the newest one, never
# chained through a name that a new import may take meanwhile. In memory only,
# on purpose: after a restart every page loads the list afresh. DELETE and
# rename never follow an alias (backend/serve.py).

_ALIASES: dict = {}
_ALIASES_LOCK = threading.Lock()


def add_alias(old: str, new: str) -> None:
    """`old` now answers as `new`, and so does every name that answered as
    `old`: after A -> B and B -> C, A leads to C directly, so a new import that
    later takes the name B cannot capture it. `new` is a real dataset again, so
    an alias it may have had from an earlier rename no longer applies."""
    if old == new:
        return
    with _ALIASES_LOCK:
        for k, v in list(_ALIASES.items()):
            if v == old:
                _ALIASES[k] = new
        _ALIASES[old] = new
        _ALIASES.pop(new, None)


def resolve_alias(datasets_dir, name):
    """The dataset name to serve for `name`: `name` itself whenever a dataset
    of that name exists (or it was never renamed), else the current name of the
    dataset it was. One hop, since add_alias keeps every alias on a current
    name. An alias that leads nowhere (the dataset was deleted since) gives
    `name` back, so the caller answers 404 for the name it was asked."""
    if not isinstance(name, str):
        return name
    with _ALIASES_LOCK:
        target = _ALIASES.get(name)
    if target is None:
        return name                           # the fast path every request takes
    if _is_dataset(datasets_dir, name):
        with _ALIASES_LOCK:
            _ALIASES.pop(name, None)
        return name
    return target if _is_dataset(datasets_dir, target) else name


def forget_aliases_to(name: str) -> None:
    """A dataset was deleted: names that led to it lead nowhere now, and must
    not lead to a new dataset given its name later."""
    with _ALIASES_LOCK:
        dead = {name}
        changed = True
        while changed:
            changed = False
            for k, v in list(_ALIASES.items()):
                if v in dead:
                    del _ALIASES[k]
                    dead.add(k)
                    changed = True


def aliases() -> dict:
    """A copy of the alias table (diagnostics)."""
    with _ALIASES_LOCK:
        return dict(_ALIASES)


def _is_dataset(datasets_dir, name: str) -> bool:
    # A folder without meta.json (the husk of a failed import, or a cache
    # written into a vanished folder) is not a dataset and does not win.
    return _is_plain_name(name) and os.path.isfile(os.path.join(datasets_dir, name, "meta.json"))


# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------

def _is_plain_name(name) -> bool:
    """One path component of our own: no separators, no NUL, not "." or ".."."""
    return (isinstance(name, str) and bool(name) and name not in (".", "..")
            and "/" not in name and "\\" not in name and "\x00" not in name)


def _meta_with(meta: dict, name: str, title) -> dict:
    meta = dict(meta)
    if "title" in meta or title is None:
        meta["name"] = name
        if title is not None:
            meta["title"] = title
        else:
            meta.pop("title", None)
        return meta
    # No title yet: put it beside the name, where conversion writes it.
    out = {"name": name, "title": title}
    out.update((k, v) for k, v in meta.items() if k not in ("name", "title"))
    return out


def _dump_meta(meta: dict) -> bytes:
    # convert.py and atlas.py both write meta.json with indent=1 and the json
    # module's defaults; a file they wrote round-trips byte for byte, so the
    # rename changes the two fields and nothing else.
    return json.dumps(meta, indent=1).encode("utf-8")


def _entry_sort_key(e):
    return str(e.get("name") or "") if isinstance(e, dict) else ""


def _manifest_renamed(manifest: dict, old: str, new: str, title: str) -> dict:
    data = dict(manifest)
    items = []
    for e in manifest.get("datasets", []):
        if isinstance(e, dict) and e.get("name") == old:
            e = dict(e, name=new, title=title)
        items.append(e)
    # Sorted by name like every other writer of the manifest (convert.py,
    # atlas.py, serve._write_manifest, serve._adopt_unlisted).
    data["datasets"] = sorted(items, key=_entry_sort_key)
    return data


def _dump_manifest(data: dict) -> bytes:
    return json.dumps(data, indent=1).encode("utf-8")


def _b64(data):
    return None if data is None else base64.b64encode(data).decode("ascii")


def _b64d(text):
    return None if text is None else base64.b64decode(text.encode("ascii"), validate=True)


def _read(path: str) -> bytes:
    with open(path, "rb") as f:
        return f.read()


def _read_or_none(path: str):
    try:
        return _read(path)
    except FileNotFoundError:
        return None


def _write_atomic(path: str, data: bytes) -> None:
    """Write `data` to `path` through a temporary file in the same folder and
    one os.replace, so a reader sees the old bytes or the new ones, never a
    mix. The data is fsynced before the replace: after a power cut the journal
    must not point at files that were never written. A link at `path` is
    replaced, not followed."""
    folder = os.path.dirname(path)
    tmp = os.path.join(folder, f".{os.path.basename(path)}.rename-{uuid.uuid4().hex[:8]}.tmp")
    try:
        with open(tmp, "wb") as f:
            f.write(data)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
        tmp = None
    finally:
        if tmp is not None:
            _remove(tmp)
    _fsync_dir(folder)


def _fsync_dir(path: str) -> None:
    # Makes a rename or replace inside `path` durable. Not every filesystem
    # allows it (NFS may refuse a directory fsync); best effort.
    try:
        fd = os.open(path, os.O_RDONLY)
    except OSError:
        return
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        os.close(fd)


def _remove(path: str) -> None:
    try:
        os.remove(path)
    except FileNotFoundError:
        pass


def _sweep_tmp(datasets_dir: str, names) -> None:
    """Temporary files a crash left from _write_atomic: in the datasets folder
    and in the folders of the dataset the journal was about."""
    folders = [datasets_dir]
    for nm in names:
        d = os.path.join(datasets_dir, nm)
        folders += [d, os.path.join(d, "plinth"), os.path.join(d, "community_cache")]
    for d in folders:
        try:
            entries = os.listdir(d)
        except OSError:
            continue
        for nm in entries:
            if _TMP_RE.match(nm):
                _remove(os.path.join(d, nm))
