"""Export folders — the server-side store behind the Export sheet.

A folder is what the user packs over a session and exports once: a list of
ITEMS (a kept view, a lasso, a result, a plot, a figure, a document), the
folder's own settings (which cells, which columns, which format), and a few
stamps. Folders belong to ONE dataset and live next to it:

    datasets/<name>/exports/folders.json        the document (all folders)
    datasets/<name>/exports/assets/<id>.<ext>   an item's frozen payload —
                                                pixels (png), typed arrays
                                                (bin), tables and geometry
                                                (json), finished PDFs

WHY ON THE SERVER, NOT IN THE BROWSER. The browser's own storage dies with a
reload, a cleared cache or a different machine, and a folder someone builds
over two hours must not. The h5ad writer (backend/export_build.py) also runs
here, and it reads the frozen payloads straight from the assets directory —
nothing is uploaded twice. There is no user concept: whoever opens the
dataset sees its folders, as in a shared lab notebook; `created_by` on a
folder is a free-text name for sorting, not an access control.

WHAT THIS MODULE DOES NOT DO. It does not interpret items. The document is
validated for SHAPE only (ids, kinds, a list of folders each holding a list
of items) so a bug in one frontend module cannot corrupt the whole store,
and everything else is carried verbatim. Rendering, recipes and payload
formats are the frontend's and the writer's business.

CONCURRENCY. Every write goes through the dataset's own lock (serve.py's
_dataset_lock) and is atomic: temp file in the same directory, then
os.replace. The document carries a monotonically increasing `version`; a
save whose `base_version` is older than what is on disk is refused with 409
so two browsers on one dataset cannot silently overwrite each other — the
client reloads and reapplies.
"""
from __future__ import annotations

import json
import os
import re
import time

SCHEMA = "pointillviz.export-folders"
SCHEMA_VERSION = 1

# The document is small by design — payloads are assets, never inline. A
# folder listing that crosses this is a frontend bug, not a big project.
MAX_DOC_BYTES = 8 << 20
# A kept 4K view at 8x is well under this; a 1.3 M-cell float32 column is 5 MB.
MAX_ASSET_BYTES = 256 << 20

ASSET_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{3,63}$")
# Content type → extension. The extension on disk is derived HERE, never from
# the request, so an asset path can only ever be <safe id>.<known ext>.
ASSET_TYPES = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/svg+xml": "svg",
    "application/json": "json",
    "application/octet-stream": "bin",
    "application/pdf": "pdf",
}
ASSET_EXTS = set(ASSET_TYPES.values())

# A file the page itself made (the CSV bundle, a figure from Design), saved
# beside the written bundles: a bare name ending in .zip, .png, .pdf or .svg,
# never a path.
SAVED_NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,150}\.(zip|png|pdf|svg)$")
MAX_SAVED_BYTES = 4 << 30

ITEM_KINDS = ("view", "selection", "result", "plot", "figure", "document")
FORMATS = ("anndata", "spatialdata")


class FolderError(ValueError):
    """A request that cannot be honoured; `status` is the HTTP status."""

    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.status = status


# ---------------------------------------------------------------- paths ----
def exports_dir(dataset_dir: str) -> str:
    return os.path.join(dataset_dir, "exports")


def doc_path(dataset_dir: str) -> str:
    return os.path.join(exports_dir(dataset_dir), "folders.json")


def assets_dir(dataset_dir: str) -> str:
    return os.path.join(exports_dir(dataset_dir), "assets")


def asset_path(dataset_dir: str, asset_id: str, ext: str) -> str:
    if not ASSET_ID_RE.match(asset_id or "") or ext not in ASSET_EXTS:
        raise FolderError(f"invalid asset id or type: {asset_id!r}.{ext!r}")
    return os.path.join(assets_dir(dataset_dir), f"{asset_id}.{ext}")


# ------------------------------------------------------------- document ----
def empty_doc() -> dict:
    return {"schema": SCHEMA, "schema_version": SCHEMA_VERSION,
            "version": 0, "saved_at": None, "active": None, "folders": []}


def load(dataset_dir: str) -> dict:
    """The document on disk, or an empty one. A file that cannot be parsed is
    reported as an error rather than silently replaced: overwriting a
    corrupt store with an empty one would turn a recoverable problem into
    a loss."""
    path = doc_path(dataset_dir)
    if not os.path.isfile(path):
        return empty_doc()
    try:
        with open(path, "r", encoding="utf-8") as fh:
            doc = json.load(fh)
    except (OSError, ValueError) as exc:
        raise FolderError(f"exports/folders.json is unreadable: {exc}", 500)
    err = validate(doc)
    if err:
        raise FolderError(f"exports/folders.json is not a valid folder store: {err}", 500)
    return doc


def validate(doc) -> str | None:
    """Shape validation only. Returns a message, or None when the document
    can be stored."""
    if not isinstance(doc, dict):
        return "document must be an object"
    if doc.get("schema") != SCHEMA:
        return f"schema must be {SCHEMA!r}"
    sv = doc.get("schema_version")
    if not isinstance(sv, int) or sv < 1:
        return "schema_version must be a positive integer"
    if sv > SCHEMA_VERSION:
        return f"schema_version {sv} is newer than this server understands ({SCHEMA_VERSION})"
    folders = doc.get("folders")
    if not isinstance(folders, list):
        return "folders must be a list"
    seen_folders: set[str] = set()
    seen_items: set[str] = set()
    for f in folders:
        if not isinstance(f, dict):
            return "every folder must be an object"
        fid = f.get("id")
        if not isinstance(fid, str) or not fid or fid in seen_folders:
            return f"folder id {fid!r} is missing or duplicated"
        seen_folders.add(fid)
        if not isinstance(f.get("name"), str) or not f["name"].strip():
            return f"folder {fid!r} needs a name"
        fmt = f.get("format", "anndata")
        if fmt not in FORMATS:
            return f"folder {fid!r}: unknown format {fmt!r}"
        items = f.get("items", [])
        if not isinstance(items, list):
            return f"folder {fid!r}: items must be a list"
        for it in items:
            if not isinstance(it, dict):
                return f"folder {fid!r}: every item must be an object"
            iid = it.get("id")
            if not isinstance(iid, str) or not iid or iid in seen_items:
                return f"item id {iid!r} is missing or duplicated"
            seen_items.add(iid)
            if it.get("kind") not in ITEM_KINDS:
                return f"item {iid!r}: unknown kind {it.get('kind')!r}"
            assets = it.get("assets", {})
            if assets is not None and not isinstance(assets, dict):
                return f"item {iid!r}: assets must be an object"
            for key, ref in (assets or {}).items():
                if not _valid_asset_ref(ref):
                    return f"item {iid!r}: asset {key!r} must be {{id, ext}} with a safe id"
    active = doc.get("active")
    if active is not None and active not in seen_folders:
        return f"active folder {active!r} does not exist"
    return None


def _valid_asset_ref(ref) -> bool:
    return (isinstance(ref, dict)
            and isinstance(ref.get("id"), str) and bool(ASSET_ID_RE.match(ref["id"]))
            and ref.get("ext") in ASSET_EXTS)


def save(dataset_dir: str, doc: dict, base_version=None) -> dict:
    """Store `doc` as the new document. `base_version` is the version the
    client last loaded; when it is given and older than what is on disk the
    save is refused (409) so a second browser's folders are never lost.

    The stored document gets a fresh `version` and `saved_at`; both are
    returned so the client can carry them forward."""
    err = validate(doc)
    if err:
        raise FolderError(err)
    encoded = json.dumps(doc, ensure_ascii=False, allow_nan=False).encode("utf-8")
    if len(encoded) > MAX_DOC_BYTES:
        raise FolderError("the folder document is too large to store", 413)

    current = load(dataset_dir)
    if base_version is not None and int(base_version) < int(current.get("version") or 0):
        raise FolderError("the folders changed elsewhere — reload before saving", 409)

    out = dict(doc)
    out["schema"] = SCHEMA
    out["schema_version"] = SCHEMA_VERSION
    out["version"] = int(current.get("version") or 0) + 1
    out["saved_at"] = _utc_now()
    _atomic_write_json(doc_path(dataset_dir), out)
    return {"version": out["version"], "saved_at": out["saved_at"]}


# --------------------------------------------------------------- assets ----
def put_asset(dataset_dir: str, asset_id: str, content_type: str, data: bytes) -> dict:
    ext = ASSET_TYPES.get((content_type or "").split(";")[0].strip().lower())
    if ext is None:
        raise FolderError(f"unsupported asset type {content_type!r}", 415)
    if not data:
        raise FolderError("empty asset body")
    if len(data) > MAX_ASSET_BYTES:
        raise FolderError("asset too large", 413)
    path = asset_path(dataset_dir, asset_id, ext)
    _atomic_write_bytes(path, data)
    return {"id": asset_id, "ext": ext, "bytes": len(data)}


def delete_asset(dataset_dir: str, asset_id: str) -> int:
    """Remove every file stored under this id (one per extension). Returns
    how many were removed; deleting what is not there is not an error."""
    if not ASSET_ID_RE.match(asset_id or ""):
        raise FolderError(f"invalid asset id {asset_id!r}")
    n = 0
    for ext in ASSET_EXTS:
        p = os.path.join(assets_dir(dataset_dir), f"{asset_id}.{ext}")
        try:
            os.remove(p)
            n += 1
        except FileNotFoundError:
            pass
    return n


def list_assets(dataset_dir: str) -> list[dict]:
    d = assets_dir(dataset_dir)
    if not os.path.isdir(d):
        return []
    out = []
    for fn in sorted(os.listdir(d)):
        stem, dot, ext = fn.rpartition(".")
        if not dot or ext not in ASSET_EXTS or not ASSET_ID_RE.match(stem):
            continue
        try:
            size = os.path.getsize(os.path.join(d, fn))
        except OSError:
            continue
        out.append({"id": stem, "ext": ext, "bytes": size})
    return out


def referenced_assets(doc: dict) -> set[str]:
    refs: set[str] = set()
    for f in doc.get("folders", []):
        for it in f.get("items", []):
            for ref in (it.get("assets") or {}).values():
                if _valid_asset_ref(ref):
                    refs.add(ref["id"])
    return refs


def gc_assets(dataset_dir: str) -> list[str]:
    """Delete assets no item refers to. Explicit, never run by save(): the
    frontend offers Undo on a removal, and an asset must outlive that offer."""
    doc = load(dataset_dir)
    keep = referenced_assets(doc)
    removed = []
    for a in list_assets(dataset_dir):
        if a["id"] not in keep:
            delete_asset(dataset_dir, a["id"])
            removed.append(a["id"])
    return removed


# --------------------------------------------------------- saved files ----
def save_file(dataset_dir: str, name: str, stream, length: int, lock=None) -> dict:
    """Write `length` bytes read from `stream` into exports/ as `name`, or as
    `<stem>_2.<ext>`, `<stem>_3.<ext>`… when that name is taken: an existing file
    is never replaced. The bytes go to a temporary file first and are renamed
    into place, under `lock` when one is given, so a half-written file never
    carries the name. Returns {file, dir, bytes}."""
    if not SAVED_NAME_RE.match(name or ""):
        raise FolderError(f"invalid file name {name!r}: letters, digits, dot, dash and underscore, ending in .zip, .png, .pdf or .svg")
    if length <= 0:
        raise FolderError("empty body")
    if length > MAX_SAVED_BYTES:
        raise FolderError("file too large", 413)
    d = exports_dir(dataset_dir)
    os.makedirs(d, exist_ok=True)
    tmp = os.path.join(d, f".{name}.{os.getpid()}.{time.time_ns()}.tmp")
    try:
        left = length
        with open(tmp, "wb") as fh:
            while left > 0:
                chunk = stream.read(min(left, 1 << 20))
                if not chunk:
                    raise FolderError("the body ended early")
                fh.write(chunk)
                left -= len(chunk)
            fh.flush()
            os.fsync(fh.fileno())
        stem, ext = name.rsplit(".", 1)
        with (lock if lock is not None else _NoLock()):
            final, k = name, 2
            while os.path.exists(os.path.join(d, final)):
                final = f"{stem}_{k}.{ext}"
                k += 1
            os.replace(tmp, os.path.join(d, final))
        return {"file": final, "dir": os.path.realpath(d), "bytes": length}
    finally:
        try:
            os.remove(tmp)
        except FileNotFoundError:
            pass


class _NoLock:
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


# -------------------------------------------------------------- helpers ----
def _utc_now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _atomic_write_bytes(path: str, data: bytes) -> None:
    d = os.path.dirname(path)
    os.makedirs(d, exist_ok=True)
    tmp = os.path.join(d, f".{os.path.basename(path)}.{os.getpid()}.tmp")
    try:
        with open(tmp, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
    finally:
        try:
            os.remove(tmp)
        except FileNotFoundError:
            pass


def _atomic_write_json(path: str, obj) -> None:
    _atomic_write_bytes(path, json.dumps(obj, ensure_ascii=False, indent=1,
                                         allow_nan=False).encode("utf-8"))
