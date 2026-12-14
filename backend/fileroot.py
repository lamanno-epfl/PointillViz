"""Server-side import paths and folder listings. POINTILLVIZ_ROOT is optional."""

from __future__ import annotations

import os
import threading

ENV = "POINTILLVIZ_ROOT"

KINDS = ("atlas", "h5ad", "store", "table")
_TABLE_ENDINGS = (".parquet", ".csv", ".csv.gz")


class OutsideRoot(PermissionError):
    """A path outside POINTILLVIZ_ROOT. Its text is the sentence the page shows."""


def root() -> str | None:
    """POINTILLVIZ_ROOT as a resolved absolute folder, or None when it is unset."""
    raw = (os.environ.get(ENV) or "").strip()
    if not raw:
        return None
    return os.path.realpath(os.path.expanduser(raw))


def start() -> str:
    """The folder a file browser opens on: the root when set, else the home folder."""
    return root() or os.path.realpath(os.path.expanduser("~"))


def contains(folder: str, path: str) -> bool:
    """Whether `path` is `folder` or lies under it. Both are resolved paths."""
    f, p = os.path.normcase(folder), os.path.normcase(path)
    try:
        return os.path.commonpath([f, p]) == f
    except ValueError:                       # another drive, or one path relative
        return False


def allowed(path: str, limit: str | None) -> bool:
    return limit is None or contains(limit, os.path.realpath(path))


def check(path: str) -> str:
    """Check before testing existence so refusals reveal no file metadata."""
    r = root()
    if allowed(path, r):
        return path
    raise OutsideRoot(f"Outside {r}, the only folder this PointillViz opens files from: {path}")


def check_pattern(pattern: str) -> None:
    """Limit atlas globs to filenames before glob can traverse directories."""
    if root() is not None and (not isinstance(pattern, str) or os.path.dirname(pattern)
                               or pattern in ("", ".", "..")):
        raise ValueError("Use a filename pattern such as *.h5ad within the selected folder.")


class PreviewTables:
    """Cached tables issued by this server for wizard previews and validation."""

    def __init__(self):
        self._entries = {}
        self._lock = threading.Lock()

    @staticmethod
    def _identity(path):
        st = os.stat(path, follow_symlinks=False)
        return st.st_dev, st.st_ino, st.st_ctime_ns, st.st_size

    def remember(self, source: str, table: str) -> None:
        if root() is None:
            return
        source = check(os.path.realpath(source))
        entry = (source, os.path.realpath(table), self._identity(table))
        with self._lock:
            self._entries[table] = entry

    def check(self, path: str) -> str:
        with self._lock:
            entry = self._entries.get(path)
        if entry:
            source, real, identity = entry
            check(source)
            if (os.path.isdir(source) and os.path.realpath(path) == real
                    and self._identity(path) == identity):
                return path
        return check(path)


def parent(folder: str) -> str | None:
    """The folder above `folder` that a browser may go up to, None at the top:
    the root when one is set, else the top of the disk."""
    r = root()
    if r is not None and os.path.normcase(folder) == os.path.normcase(r):
        return None
    up = os.path.dirname(folder)
    return None if up == folder else up


def resolve_folder(raw: str | None) -> str:
    """The existing folder a listing request names (`~` expanded, symlinks
    resolved); the start folder when none is named. Raises OutsideRoot,
    FileNotFoundError."""
    if not raw:
        return start()
    real = os.path.realpath(os.path.expanduser(str(raw)))
    check(real)
    if not os.path.isdir(real):
        raise FileNotFoundError(f"Not a directory: {raw}")
    return real


def _is_table(name: str, full: str) -> bool:
    low = name.lower()
    if low.endswith(".parquet") and os.path.isdir(full):
        return True                          # a folder of Parquet parts is one table
    return low.endswith(_TABLE_ENDINGS) and os.path.isfile(full)


def _choosable(kind: str, name: str, full: str):
    """The entry `full` makes in a `kind` listing: "h5ad", "store" or "table"
    when it is chosen, "dir" when it is entered, None when it is left out."""
    from backend import spatialstore

    is_dir = os.path.isdir(full)
    if kind == "table":
        # A store can contain a selectable points table.
        if name.startswith("."):
            return None
        return "table" if _is_table(name, full) else ("dir" if is_dir else None)
    if kind in ("atlas", "h5ad") and name.endswith(".h5ad") and os.path.isfile(full):
        return "h5ad"
    if not is_dir or name.startswith("."):
        return None
    if name.endswith(".zarr") or spatialstore.is_store(full):
        return "store" if kind in ("atlas", "store") and spatialstore.is_store(full) else None
    return "dir"


def _count(kind: str, folder: str, limit: str | None) -> int:
    """How many entries a subfolder offers to choose, by name, opening nothing."""
    try:
        names = os.listdir(folder)
    except OSError:
        return 0
    n = 0
    for nm in names:
        low = nm.lower()
        if limit is not None and low.endswith((".h5ad", ".zarr", *_TABLE_ENDINGS)):
            full = os.path.join(folder, nm)
            if os.path.islink(full) and not allowed(full, limit):
                continue
        if kind in ("atlas", "h5ad") and low.endswith(".h5ad"):
            n += 1
        elif kind in ("atlas", "store") and low.endswith(".zarr") and os.path.isdir(os.path.join(folder, nm)):
            n += 1
        elif kind == "table" and low.endswith(_TABLE_ENDINGS):
            n += 1
    return n


def listing(raw: str | None, kind: str = "atlas") -> dict:
    """List immediate folders and selectable entries for one picker."""
    if kind not in KINDS:
        raise ValueError(f"kind must be one of: {', '.join(KINDS)}")
    d = resolve_folder(raw)
    r = root()
    dirs, files = [], []
    for nm in sorted(os.listdir(d)):
        full = os.path.join(d, nm)
        if r is not None and os.path.islink(full) and not allowed(full, r):
            continue
        what = _choosable(kind, nm, full)
        if what == "dir":
            n = _count(kind, full, r)
            dirs.append({"name": nm, "path": full, "n": n, **({"n_h5ad": n} if kind == "atlas" else {})})
        elif what is not None:
            files.append({"name": nm, "path": full, "kind": what})
    out = {"path": d, "parent": parent(d), "root": root(), "dirs": dirs, "files": files}
    if kind == "atlas":
        out["n_h5ad"] = len(files)
    return out
