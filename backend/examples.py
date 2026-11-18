"""
Example datasets: the home page's Example Datasets. Each is one zip archive on
Zenodo and one conversion script; scripts/examples/README.md is the contract
(the catalog, the archive's layout, describe() and run()).

A download is one job on a thread of its own, in these phases:

    download   the archive, streamed to uploads/examples/<slug>/<zip>.part and
               renamed to <zip> when complete, every request sending USER_AGENT.
               A .part left by an earlier job is resumed with a Range request; a
               dropped connection is resumed the same way, up to RETRIES times.
               What is not the archive is refused at once and not kept: a web
               page (text/html, on any status, or a body that does not start
               as a zip does), a 429, or a size other than the catalog's.
    verify     its md5 against the catalog's, else against the one the server
               sent (an ETag "md5:<hex>" or a Content-MD5 header), and its size
               against the catalog's.
    extract    into uploads/examples/<slug>/extract/. An absolute path, a `..`,
               a link, a special file, a duplicate name, an encrypted entry, or
               an archive that expands to more than MAX_RATIO times its size or
               beyond the free disk refuses the whole archive.
    describe   the script's describe(source), with `introspection`, what
               /api/introspect answers for its .h5ad (backend/introspect.py),
               and `transcripts`, what /api/introspect_table answers for the
               table its schema attaches (backend/transcripts.py).
    convert    the script's run(source, out_root, unique_name=True, progress,
               manifest_lock, on_name) in a process of its own (_convert_child
               says why), one example at a time; the server's closing kills it.
    done       the dataset it built is recorded in uploads/examples/built.json;
               the archive and the extracted files are removed, except the
               .h5ad the dataset records as its source (the QC AnnData panel
               and layers attached later read it).

`error` or `cancelled` ends a job in place of any of them. `fraction` runs 0..1
over the whole job; SPANS gives each phase its share, the download most of it.
A cancel stops a download, a check or an extraction at once and removes what it
wrote. A conversion cannot stop part-way without leaving half a dataset, so a
cancel during it takes effect when the conversion returns: the job ends
cancelled and the dataset it built is kept and recorded. After an error the
verified archive (or the .part) stays, so the next download of that example
does not fetch it again.

Jobs live in memory only. A dataset counts as built from an example while its
folder holds a meta.json; a rename carries the record along (dataset_renamed).

Overrides, for development and tests:
    PV_EXAMPLES_CATALOG   another catalog.json
    PV_EXAMPLES_SCRIPTS   another folder of <slug>.py scripts
    PV_EXAMPLES_KEEP=1    keep the archive and the extracted folder after success
A catalog entry's own `url` (http, https or file) replaces the Zenodo URL.
"""

from __future__ import annotations

import base64
import binascii
import contextlib
import hashlib
import http.client
import importlib.util
import io
import inspect
import ipaddress
import json
import multiprocessing
import os
import re
import shutil
import signal
import socket
import stat
import sys
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zipfile
import zlib
from collections import deque

#: The share of `fraction` each phase covers.
SPANS = {"download": (0.0, 0.70), "verify": (0.70, 0.74), "extract": (0.74, 0.80),
         "describe": (0.80, 0.83), "convert": (0.83, 1.0)}
TERMINAL = frozenset(("done", "error", "cancelled"))

CHUNK = 1 << 20
#: Sent with every download. Zenodo answers a request without a User-Agent
#: with a web page in place of the file.
USER_AGENT = "PointillViz/1.0 (example datasets)"
#: Seconds a connection may stay silent before it counts as dropped.
TIMEOUT_S = 30.0
#: Reconnections after a dropped connection, with a backoff of 1, 2, 4, ... s.
RETRIES = 5
#: An archive that expands to more than this many times its size is refused.
MAX_RATIO = 100
MAX_MEMBERS = 200_000
#: Free disk kept beyond what a download or an extraction needs.
DISK_MARGIN = 512 << 20
#: How long a finished job stays readable (the latest job of an example stays,
#: without its describe and result).
JOB_TTL_S = 3600.0
#: How long a cancel waits for the job to stop before it answers.
CANCEL_WAIT_S = 5.0
SPEED_WINDOW_S = 4.0
IMAGE_EXTS = (".webp", ".png", ".jpg", ".jpeg")

_SLUG_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]*$")
_ZIP_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]*\.zip$")
_DATASET_RE = re.compile(r"^[A-Za-z0-9_.-]+$")
_MD5_RE = re.compile(r"^[0-9a-f]{32}$")

_PUBLIC = ("id", "slug", "name", "phase", "bytes", "total", "fraction", "speed", "message",
           "warnings", "cancel_requested", "has_describe")
_OPTIONAL = ("describe", "dataset", "result", "error")

# Script modules are loaded one at a time: the folder goes on sys.path once and
# the module is executed under its own name.
_IMPORT_LOCK = threading.Lock()


def _phase_fraction(job: dict):
    """How far the job is through its current phase, 0..1, or None."""
    phase = job["phase"]
    if phase == "done":
        return 1.0
    if phase == "download":
        total = job.get("total")
        return round(min(1.0, (job.get("bytes") or 0) / total), 4) if total else None
    span = SPANS.get(phase)
    if span is None:
        return None
    lo, hi = span
    return round(max(0.0, min(1.0, (float(job["fraction"]) - lo) / (hi - lo))), 4)


def load_script(scripts_dir: str, slug: str):
    """The example's script module (scripts/examples/<slug>.py), imported under
    its own name; ExampleError when it is missing, does not load, or lacks
    describe() or run()."""
    path = os.path.join(scripts_dir, f"{slug}.py")
    if not os.path.isfile(path):
        raise ExampleError(f"This example has no conversion script ({slug}.py is not in "
                           f"{scripts_dir}).", reason="script")
    modname = "pv_example_" + re.sub(r"\W", "_", slug)
    try:
        with _IMPORT_LOCK:
            # The scripts import their shared helpers (_common) by name.
            if scripts_dir not in sys.path:
                sys.path.append(scripts_dir)
            spec = importlib.util.spec_from_file_location(modname, path)
            module = importlib.util.module_from_spec(spec)
            sys.modules[modname] = module
            try:
                spec.loader.exec_module(module)
            except BaseException:
                sys.modules.pop(modname, None)
                raise
    except Exception as exc:                                        # noqa: BLE001
        sys.stderr.write(traceback.format_exc())
        raise ExampleError(f"The example's conversion script could not be loaded "
                           f"({_one_line(exc)}). The server's log has the details.",
                           reason="script")
    if not callable(getattr(module, "describe", None)) or not callable(getattr(module, "run", None)):
        raise ExampleError(f"The example's script {slug}.py has no describe() or no run().",
                           reason="script")
    return module


class _ParentLock:
    """The manifest lock in a conversion's process: the server holds its real
    lock from "lock" to "unlock", in its own process, where every other writer of
    the manifest takes it."""

    def __init__(self, conn):
        self.conn = conn

    def __enter__(self):
        self.conn.send(("lock",))
        if self.conn.recv() != "locked":
            raise RuntimeError("the server did not grant the manifest lock")
        return self

    def __exit__(self, *exc):
        with contextlib.suppress(OSError):
            self.conn.send(("unlock",))
        return False


def _convert_child(conn, scripts_dir: str, slug: str, source: str, out_root: str) -> None:
    """The process one example's conversion runs in, spawned by the server.

    Why a process of its own (backend/posthoc.py child_main has the details):
    the image pyramid and the boundary tiles fork a pool of workers, and a fork
    copies every lock the server's other threads hold at that instant — a request
    thread logging a poll of this very job holds stderr's — so a worker can block
    forever and the pool's join() with it. A spawned process forks from a single
    thread. It tells the server ("progress", pct, msg), asks it for the manifest
    lock (("lock",), ("unlock",)) and to claim the dataset's name (("name", name),
    answered "ok" or a sentence), and ends with ("done", run()'s answer) or
    ("error", sentence, reason). It makes a process group of its own, so the
    server's closing kills it with the pool it forks."""
    from multiprocessing import resource_tracker
    tracker = resource_tracker._resource_tracker
    if tracker._fd is not None:
        os.close(tracker._fd)
        tracker._fd = None
    tracker.ensure_running()
    os.setpgrp()
    signal.signal(signal.SIGTTOU, signal.SIG_IGN)

    def progress(pct, msg=""):
        conn.send(("progress", pct, "" if msg is None else str(msg)))

    def on_name(name):
        conn.send(("name", name))
        answer = conn.recv()
        if answer != "ok":
            raise ExampleError(str(answer), reason="busy")
    try:
        module = load_script(scripts_dir, slug)
        kwargs = {"name": None, "unique_name": True, "progress": progress,
                  "manifest_lock": _ParentLock(conn)}
        if _accepts(module.run, "on_name"):
            kwargs["on_name"] = on_name
        outcome = ("done", _plain(module.run(source, out_root, **kwargs)))
    except ExampleError as exc:
        outcome = ("error", exc.message, exc.reason)
    except Exception as exc:                                            # noqa: BLE001
        traceback.print_exc()
        outcome = ("error", f"Converting the example failed ({_one_line(exc)}). The "
                            "downloaded archive is kept, so pressing Download again retries "
                            "without downloading it; the server's log has the details.", "convert")
    with contextlib.suppress(OSError):
        conn.send(outcome)
    conn.close()


def _kill_tree(proc) -> None:
    """SIGKILL a conversion's process and the pool it forked: the process group
    _convert_child makes first thing. Until it has, the process is in the
    server's own group, which must never be signalled: then it goes alone."""
    try:
        if proc.exitcode is not None:
            return
        pid = proc.pid
        if os.getpgid(pid) == pid:
            os.killpg(pid, signal.SIGKILL)
        else:
            os.kill(pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass


class ExampleError(Exception):
    """A refusal or a failure, as a sentence for the person who asked.

    `status` is the HTTP status a route answers with, `reason` a word the page
    can test, `job` the job's snapshot when the refusal concerns one."""

    def __init__(self, message: str, status: int = 400, reason: str | None = None, job=None):
        super().__init__(message)
        self.message = message
        self.status = status
        self.reason = reason
        self.job = job


class _Cancelled(Exception):
    pass


class _Interrupted(Exception):
    """The connection dropped or the server failed for now: worth retrying."""


class _Response:
    """An archive being read: `body` (read, close), `total` bytes of the whole
    archive or None, `md5` the server sent or None, `etag`, and `start`, the
    offset the body begins at."""

    def __init__(self, body, total, md5=None, etag=None, start=0):
        self.body, self.total, self.md5, self.etag, self.start = body, total, md5, etag, start


# ---- helpers -----------------------------------------------------------------

def _size_text(n) -> str:
    n = float(n or 0)
    for unit, scale in (("GB", 1e9), ("MB", 1e6), ("kB", 1e3)):
        if n >= scale:
            return f"{n / scale:.1f} {unit}"
    return f"{int(n)} bytes"


def _one_line(exc) -> str:
    text = " ".join(str(exc).split())
    name = type(exc).__name__
    if not text:
        text = name
    elif name not in ("ExampleError", "OSError") and not text.startswith(name):
        text = f"{name}: {text}"
    return text if len(text) <= 300 else text[:297] + "..."


def _reason(exc) -> str:
    """A short cause for a network failure."""
    inner = getattr(exc, "reason", None)
    if isinstance(inner, BaseException):
        exc = inner
    elif isinstance(inner, str) and inner:
        return inner
    if isinstance(exc, (socket.timeout, TimeoutError)):
        return f"no data for {int(TIMEOUT_S)} s"
    if isinstance(exc, http.client.IncompleteRead):
        return "the connection closed before the end"
    text = getattr(exc, "strerror", None) or " ".join(str(exc).split())
    return text or type(exc).__name__


def _remove(path) -> None:
    if os.path.isdir(path) and not os.path.islink(path):
        shutil.rmtree(path, ignore_errors=True)
    else:
        with contextlib.suppress(FileNotFoundError, IsADirectoryError, PermissionError):
            os.remove(path)


def _inside(path, root) -> bool:
    real, base = os.path.realpath(path), os.path.realpath(root)
    return real == base or real.startswith(base + os.sep)


def _md5_text(value):
    """A catalog's md5 (bare or "md5:<hex>"), lower case, or None."""
    if not value:
        return None
    text = str(value).strip().lower()
    if text.startswith("md5:"):
        text = text[4:]
    return text if _MD5_RE.match(text) else None


def sent_md5(headers, partial: bool):
    """The md5 of the whole archive a server sent: an ETag "md5:<hex>" (how
    Zenodo names its files' checksums), else, on a full answer, Content-MD5 in
    hex or in base64. None when it sent neither."""
    m = re.search(r"md5:([0-9a-fA-F]{32})", headers.get("ETag") or "")
    if m:
        return m.group(1).lower()
    if partial:
        return None          # on a 206 a Content-MD5 covers the part sent
    cm = (headers.get("Content-MD5") or "").strip()
    if re.fullmatch(r"[0-9a-fA-F]{32}", cm):
        return cm.lower()
    try:
        raw = base64.b64decode(cm, validate=True)
    except (binascii.Error, ValueError):
        return None
    return raw.hex() if len(raw) == 16 else None


def _is_html(content_type) -> bool:
    return (content_type or "").split(";")[0].strip().lower() in ("text/html", "application/xhtml+xml")


def _not_the_archive(clause: str, zenodo: bool = True) -> ExampleError:
    """What arrived is not the archive: `clause` says what it was."""
    hint = (" Zenodo answers this way while it limits downloads from a network, or while a "
            "record is not public yet: press Download again in a while." if zenodo else "")
    return ExampleError(f"{clause}, so it is not the archive and nothing was kept.{hint}",
                        reason="refused")


def _is_loopback(host) -> bool:
    if not host:
        return False
    if host.lower() == "localhost":
        return True
    try:
        return ipaddress.ip_address(host.strip("[]")).is_loopback
    except ValueError:
        return False


def _opener(host):
    """urllib's opener; a loopback host is reached without the environment's proxy."""
    if _is_loopback(host):
        return urllib.request.build_opener(urllib.request.ProxyHandler({}))
    return urllib.request.build_opener()


def _abort(body) -> None:
    """Shut down the socket under an HTTP answer, so a read blocked on it
    returns now. A local file's reads do not block and need nothing."""
    try:
        sock = body.fp.raw._sock
    except AttributeError:
        return
    with contextlib.suppress(OSError):
        socket.socket.shutdown(sock, socket.SHUT_RDWR)


def _accepts(fn, name: str) -> bool:
    try:
        params = inspect.signature(fn).parameters
    except (TypeError, ValueError):
        return False
    return name in params or any(p.kind is inspect.Parameter.VAR_KEYWORD for p in params.values())


def _plain(obj):
    """`obj` as JSON values (numpy scalars and arrays included)."""
    def default(o):
        tolist = getattr(o, "tolist", None)
        if callable(tolist):
            return tolist()
        item = getattr(o, "item", None)
        if callable(item):
            return item()
        return str(o)
    return json.loads(json.dumps(obj, default=default))


def _cell_extent(intro, schema):
    """The cells' x/y range in the schema's spatial key, from the introspection:
    what the wizard sends /api/introspect_table as `cell_extent`."""
    key = (schema.get("spatial") or {}).get("obsm_key") if isinstance(schema, dict) else None
    for d in (intro or {}).get("obsm") or []:
        lo, hi = d.get("min"), d.get("max")
        if d.get("name") == key and isinstance(lo, list) and isinstance(hi, list) \
                and len(lo) >= 2 and len(hi) >= 2 and None not in (lo[0], lo[1], hi[0], hi[1]):
            return {"x": [lo[0], hi[0]], "y": [lo[1], hi[1]]}
    return None


def safe_members(infos):
    """[(path parts, ZipInfo)] of an archive's entries, or ExampleError naming
    the first entry that would land outside the folder it is extracted into, is
    a link or a special file, is encrypted, or repeats a name."""
    if len(infos) > MAX_MEMBERS:
        raise ExampleError(f"The archive holds {len(infos):,} entries, far more than an example "
                           "has; it was not extracted.", reason="unsafe")
    files, dirs, out = set(), set(), []
    for info in infos:
        name = info.filename
        parts = [p for p in name.split("/") if p not in ("", ".")]
        mode = info.external_attr >> 16
        bad = None
        if not name or "\x00" in name or "\\" in name:
            bad = "a name with a backslash or a NUL"
        elif name.startswith("/") or re.match(r"^[A-Za-z]:", name):
            bad = "an absolute path"
        elif ".." in parts:
            bad = "a path that climbs out of its folder (..)"
        elif mode and stat.S_IFMT(mode) not in (0, stat.S_IFREG, stat.S_IFDIR):
            bad = "a symbolic link" if stat.S_ISLNK(mode) else "a special file"
        elif info.flag_bits & 0x1:
            bad = "an encrypted file"
        elif not parts and not info.is_dir():
            bad = "a file without a name"
        if bad:
            raise ExampleError(f"The archive holds {bad} ({name!r}), so it is not safe to extract "
                               "and was not extracted.", reason="unsafe")
        if not parts:
            continue
        key = "/".join(parts)
        # A folder named twice is harmless; a file named twice, or a file and a
        # folder of one name, is not.
        if key in files or (not info.is_dir() and key in dirs):
            raise ExampleError(f"The archive holds two entries named {key!r} and was not "
                               "extracted.", reason="unsafe")
        (dirs if info.is_dir() else files).add(key)
        out.append((parts, info))
    return out


# ---- the job manager ---------------------------------------------------------

class Examples:
    """The catalog, the download jobs and the record of what they built, for
    one app folder. The server makes one (backend/serve.py, _examples)."""

    def __init__(self, root, *, datasets_dir=None, uploads_dir=None, frontend_dir=None,
                 manifest_lock=None, claim=None, release=None, catalog=None, scripts=None,
                 keep=None):
        """`claim(name, job_id)` → None when the dataset name is now this job's,
        else the claim in the way; `release(name, job_id)` ends it. They are
        handed to a script whose run() takes `on_name`."""
        self.root = os.path.abspath(root)
        self.datasets_dir = datasets_dir or os.path.join(self.root, "datasets")
        self.work_root = os.path.join(uploads_dir or os.path.join(self.root, "uploads"), "examples")
        self.frontend_dir = frontend_dir or os.path.join(self.root, "frontend")
        here = os.path.join(self.root, "scripts", "examples")
        self.catalog_path = os.path.abspath(catalog or os.environ.get("PV_EXAMPLES_CATALOG")
                                            or os.path.join(here, "catalog.json"))
        self.scripts_dir = os.path.abspath(scripts or os.environ.get("PV_EXAMPLES_SCRIPTS") or here)
        if keep is None:
            keep = (os.environ.get("PV_EXAMPLES_KEEP") or "").strip().lower() in ("1", "true", "yes")
        self.keep = bool(keep)
        self.manifest_lock = manifest_lock
        self._claim = claim
        self._release = release
        self._cond = threading.Condition()
        self._jobs: dict[str, dict] = {}
        # job id -> {"cancel": Event, "thread": Thread, "stream": an open answer}
        self._ctl: dict[str, dict] = {}
        self._active: dict[str, str] = {}    # slug -> the job whose thread runs
        self._latest: dict[str, str] = {}    # slug -> its newest job
        self._records_lock = threading.Lock()
        # Introspection and conversion read the whole .h5ad: one example at a time.
        self._heavy = threading.BoundedSemaphore(1)
        self._procs: dict[str, object] = {}  # job id -> its conversion's process
        self._closing = False                # set once the server closes: no new conversion
        self._said: set = set()

    # ---- the catalog ----------------------------------------------------------

    def catalog(self) -> dict:
        """The catalog, with the entries that lack a usable slug or zip name left out."""
        try:
            with open(self.catalog_path, encoding="utf-8") as f:
                cat = json.load(f)
        except (OSError, ValueError) as exc:
            raise ExampleError(f"The example catalog could not be read ({self.catalog_path}: "
                               f"{_one_line(exc)}).", 500, "catalog")
        if not isinstance(cat, dict) or not isinstance(cat.get("datasets"), list):
            raise ExampleError(f"The example catalog {self.catalog_path} lists no datasets.",
                               500, "catalog")
        entries, seen = [], set()
        for e in cat["datasets"]:
            slug = e.get("slug") if isinstance(e, dict) else None
            if not isinstance(slug, str) or not _SLUG_RE.match(slug) or slug in seen:
                self._skipped(f"catalog entry skipped (no usable slug): {str(e)[:200]}")
                continue
            e = dict(e)
            e["zip"] = e.get("zip") or f"{slug}.zip"
            if not isinstance(e["zip"], str) or not _ZIP_RE.match(e["zip"]):
                self._skipped(f"catalog entry {slug} skipped: its zip is no plain .zip file name")
                continue
            seen.add(slug)
            entries.append(e)
        return {**cat, "datasets": entries}

    def _skipped(self, line: str) -> None:
        """Log a catalog problem once, not at every listing."""
        if line not in self._said:
            self._said.add(line)
            print(f"  [examples] {line}", file=sys.stderr, flush=True)

    @staticmethod
    def archive_url(cat: dict, entry: dict):
        """The archive's URL: the entry's own `url`, else the Zenodo record's
        file URL. None while the record is unpublished or the URL is no
        http, https or file URL."""
        url = entry.get("url")
        if not url:
            z = cat.get("zenodo") if isinstance(cat.get("zenodo"), dict) else {}
            record, template = z.get("record"), z.get("file_url")
            if record in (None, "") or not template:
                return None
            try:
                url = str(template).format(record=urllib.parse.quote(str(record), safe=""),
                                           file=urllib.parse.quote(entry["zip"], safe=""))
            except (KeyError, IndexError, ValueError):
                return None
        url = str(url)
        if urllib.parse.urlparse(url).scheme.lower() not in ("http", "https", "file"):
            return None
        return url

    def _image(self, slug: str):
        folder = os.path.join(self.frontend_dir, "assets", "examples")
        for ext in IMAGE_EXTS:
            if os.path.isfile(os.path.join(folder, slug + ext)):
                return "/static/assets/examples/" + urllib.parse.quote(slug + ext)
        return None

    def listing(self) -> dict:
        """GET /api/examples: the catalog's entries, each with `state`
        (available | downloading | converting | ready | error), `job` (the
        running job's id), `dataset` (the dataset it built, while its folder
        is there), `image`, `downloadable`, and `error` in the error state."""
        cat = self.catalog()
        built = self._records()
        with self._cond:
            self._reap(time.time())
            latest = {s: dict(self._jobs[j]) for s, j in self._latest.items() if j in self._jobs}
            active = dict(self._active)
        items = []
        for entry in cat["datasets"]:
            slug = entry["slug"]
            job = latest.get(slug)
            running = job is not None and active.get(slug) == job["id"] \
                and job["phase"] not in TERMINAL
            dataset = self._built_dataset(built.get(slug))
            if running:
                state = "downloading" if job["phase"] in ("download", "verify") else "converting"
            elif dataset:
                state = "ready"
            elif job is not None and job["phase"] == "error":
                state = "error"
            else:
                state = "available"
            item = dict(entry)
            item.update(state=state, job=job["id"] if running else None, dataset=dataset,
                        image=self._image(slug),
                        downloadable=self.archive_url(cat, entry) is not None)
            if state == "error":
                item["error"] = job.get("error")
            items.append(item)
        return {"status": "ok", "categories": cat.get("categories") or [], "datasets": items}

    # ---- the record of what each example built ---------------------------------

    @property
    def records_path(self) -> str:
        return os.path.join(self.work_root, "built.json")

    def _records(self) -> dict:
        try:
            with open(self.records_path, encoding="utf-8") as f:
                built = json.load(f).get("built")
        except (OSError, ValueError, AttributeError):
            return {}
        if not isinstance(built, dict):
            return {}
        return {k: [n for n in v if isinstance(n, str)] for k, v in built.items() if isinstance(v, list)}

    def _write_records(self, built: dict) -> None:
        os.makedirs(self.work_root, exist_ok=True)
        tmp = f"{self.records_path}.{uuid.uuid4().hex[:8]}.tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump({"version": 1, "built": built}, f, indent=1)
        os.replace(tmp, self.records_path)

    def _record(self, slug: str, name: str) -> None:
        with self._records_lock:
            built = self._records()
            built[slug] = ([n for n in built.get(slug, []) if n != name] + [name])[-20:]
            self._write_records(built)

    def _built_dataset(self, names):
        """The newest of `names` whose folder holds a meta.json, or None."""
        for name in reversed(names or []):
            if _DATASET_RE.match(name) and not name.startswith(".") \
                    and os.path.isfile(os.path.join(self.datasets_dir, name, "meta.json")):
                return name
        return None

    def dataset_renamed(self, old: str, new: str) -> None:
        """A dataset an example built was renamed: its record follows it."""
        with self._records_lock:
            built = self._records()
            hit = {s for s, names in built.items() if old in names}
            if not hit:
                return
            for s in hit:
                built[s] = [new if n == old else n for n in built[s]]
            self._write_records(built)

    # ---- jobs ------------------------------------------------------------------

    def _snapshot(self, job: dict, brief: bool = False) -> dict:
        snap = {k: (list(job[k]) if isinstance(job[k], list) else job[k]) for k in _PUBLIC}
        # The phase's own share (0..1, null when unknown) and when it began
        # (ms since the epoch), so a page can show a phase's bar and clock.
        snap["phase_fraction"] = _phase_fraction(job)
        snap["phase_started"] = round(float(job.get("phase_started") or job["started_at"]) * 1000)
        for k in _OPTIONAL:
            if job.get(k) is not None and not (brief and k in ("describe", "result")):
                snap[k] = job[k]
        return snap

    def _reap(self, now: float) -> None:
        """Drop finished jobs past the TTL. The caller holds self._cond."""
        for jid in list(self._jobs):
            job = self._jobs[jid]
            if job["finished_at"] is None or now - job["finished_at"] < JOB_TTL_S:
                continue
            if self._latest.get(job["slug"]) == jid:
                job["describe"] = job["result"] = None
                job["has_describe"] = False
                continue
            del self._jobs[jid]
            self._ctl.pop(jid, None)

    def job(self, job_id, brief: bool = False):
        """GET /api/examples/job: the job's snapshot, or None for an unknown id.
        `brief` leaves out describe and result."""
        with self._cond:
            self._reap(time.time())
            job = self._jobs.get(job_id) if isinstance(job_id, str) else None
            return self._snapshot(job, brief) if job else None

    def start(self, slug):
        """POST /api/examples/download: (the job's snapshot, whether it started
        now). An example whose job is running answers that job."""
        if not isinstance(slug, str) or not slug:
            raise ExampleError("slug is required", 400, "invalid")
        cat = self.catalog()
        entry = next((e for e in cat["datasets"] if e["slug"] == slug), None)
        if entry is None:
            raise ExampleError(f"There is no example dataset called {slug!r}.", 404, "unknown")
        url = self.archive_url(cat, entry)
        if url is None:
            raise ExampleError(f"{entry.get('name') or slug} is not published yet, so it cannot "
                               "be downloaded.", 409, "unpublished")
        with self._cond:
            cur_id = self._active.get(slug)
            cur = self._jobs.get(cur_id) if cur_id else None
            if cur is not None and cur["phase"] not in TERMINAL:
                if not cur["cancel_requested"]:
                    return self._snapshot(cur), False
                if cur["phase"] == "convert":
                    # Its conversion goes on to the end either way: carry on with it.
                    cur["cancel_requested"] = False
                    self._ctl[cur_id]["cancel"].clear()
                    cur["message"] = "Converting"
                    return self._snapshot(cur), False
            previous = self._ctl[cur_id]["thread"] if cur is not None else None
            job_id = uuid.uuid4().hex[:12]
            size = entry.get("size") if isinstance(entry.get("size"), int) else None
            job = {"id": job_id, "slug": slug, "name": entry.get("name") or slug,
                   "phase": "download", "bytes": 0, "total": size, "fraction": 0.0,
                   "speed": 0.0, "message": "Starting", "warnings": [],
                   "cancel_requested": False, "has_describe": False, "describe": None,
                   "dataset": None, "result": None, "error": None,
                   "started_at": time.time(), "phase_started": time.time(), "finished_at": None}
            ctl = {"cancel": threading.Event(), "thread": None, "stream": None}
            ctl["thread"] = threading.Thread(target=self._work, name=f"pv-example-{slug}",
                                             args=(job_id, dict(entry), url, previous), daemon=True)
            self._jobs[job_id] = job
            self._ctl[job_id] = ctl
            self._active[slug] = job_id
            self._latest[slug] = job_id
            snap = self._snapshot(job)
        try:
            ctl["thread"].start()
        except BaseException as exc:
            self._finish(job_id, "error", error=f"The download could not start ({_one_line(exc)}).")
            raise
        return snap, True

    def cancel(self, job_id):
        """POST /api/examples/cancel: the job's snapshot after the cancel, or None
        for an unknown id. Waits up to CANCEL_WAIT_S for a download, check or
        extraction to stop (its files are gone by then); a conversion runs on to
        its end, and the job ends cancelled when it returns."""
        with self._cond:
            job = self._jobs.get(job_id) if isinstance(job_id, str) else None
            if job is None:
                return None
            if job["phase"] in TERMINAL:
                raise ExampleError("This job has already finished.", 409, "finished",
                                   job=self._snapshot(job, brief=True))
            ctl = self._ctl[job_id]
            job["cancel_requested"] = True
            ctl["cancel"].set()
            job["message"] = ("Stopping when the conversion is done: it cannot stop part-way"
                              if job["phase"] == "convert" else "Cancelling")
            stream = ctl.get("stream")
        print(f"  [example {job['slug']}] cancel requested in {job['phase']}", flush=True)
        if stream is not None:
            _abort(stream)
        deadline = time.monotonic() + CANCEL_WAIT_S
        with self._cond:
            while job["phase"] not in TERMINAL and job["phase"] != "convert":
                left = deadline - time.monotonic()
                if left <= 0:
                    break
                self._cond.wait(left)
            return self._snapshot(job, brief=True)

    # ---- job state ---------------------------------------------------------------

    def _update(self, job_id: str, **fields) -> None:
        with self._cond:
            job = self._jobs.get(job_id)
            if job is None or job["phase"] in TERMINAL:
                return
            if "fraction" in fields:
                fields["fraction"] = round(max(job["fraction"], min(1.0, float(fields["fraction"]))), 4)
            job.update(fields)

    def _phase(self, job_id: str, phase: str, message: str, ctl=None) -> None:
        """Enter `phase`. With `ctl`, a cancel already asked for stops the job
        instead, decided under the lock a cancel takes."""
        with self._cond:
            if ctl is not None and ctl["cancel"].is_set():
                raise _Cancelled()
            job = self._jobs[job_id]
            job["phase"] = phase
            job["phase_started"] = time.time()
            if not job["cancel_requested"]:
                job["message"] = message
            job["speed"] = 0.0
            job["fraction"] = round(max(job["fraction"], SPANS[phase][0]), 4)
            self._cond.notify_all()
            slug = job["slug"]
        print(f"  [example {slug}] {phase}: {message}", flush=True)

    def _within(self, phase: str, part: float) -> float:
        lo, hi = SPANS[phase]
        return lo + (hi - lo) * max(0.0, min(1.0, part))

    def _warn(self, job_id: str, text: str) -> None:
        with self._cond:
            job = self._jobs.get(job_id)
            if job is not None:
                job["warnings"].append(text)
                del job["warnings"][:-100]

    def _finish(self, job_id: str, phase: str, **fields) -> None:
        """End the job: its terminal phase, and its example free for a new job."""
        with self._cond:
            job = self._jobs[job_id]
            job.update(fields)
            job["phase"] = phase
            job["speed"] = 0.0
            job["finished_at"] = time.time()
            if phase == "done":
                job["fraction"] = 1.0
            if self._active.get(job["slug"]) == job_id:
                del self._active[job["slug"]]
            self._ctl[job_id]["stream"] = None
            self._cond.notify_all()
            slug, message = job["slug"], job.get("error") or job["message"]
        print(f"  [example {slug}] {phase}: {message}", flush=True)

    @staticmethod
    def _check(ctl) -> None:
        if ctl["cancel"].is_set():
            raise _Cancelled()

    # ---- the worker ----------------------------------------------------------------

    def _work(self, job_id: str, entry: dict, url: str, previous) -> None:
        slug = entry["slug"]
        ctl = self._ctl[job_id]
        work = os.path.join(self.work_root, slug)
        try:
            if previous is not None and previous.is_alive():
                self._update(job_id, message="Waiting for the previous download of this example to stop")
                previous.join()
            self._check(ctl)
            archive, md5, sent = self._download(job_id, ctl, entry, url, work)
            self._verify(job_id, ctl, entry, archive, md5, sent)
            source = self._extract(job_id, ctl, entry, archive, work)
            module = self._load_script(slug)
            with self._heavy_gate(job_id, ctl):
                self._describe(job_id, ctl, module, source, work)
                self._phase(job_id, "convert", "Converting", ctl)
                name, result = self._convert(job_id, slug, source)
            self._record(slug, name)
            if not self.keep:
                self._keep_source_only(job_id, work)
            with self._cond:
                late_cancel = self._jobs[job_id]["cancel_requested"]
            if late_cancel:
                self._finish(job_id, "cancelled", dataset=name, result=result,
                             message=f"Cancelled once the conversion had finished, as it cannot "
                                     f"stop part-way: {name} is built and kept. Delete it from "
                                     "the home page if it is not wanted.")
            else:
                self._finish(job_id, "done", dataset=name, result=result, message="Done")
        except _Cancelled:
            self._clean_cancelled(work, entry)
            self._finish(job_id, "cancelled", message="Cancelled. Nothing was kept.")
        except ExampleError as exc:
            print(f"  [example {slug}] {exc.message}", file=sys.stderr, flush=True)
            self._clean_failed(work, entry, discard=exc.reason in ("refused", "damaged", "unsafe"))
            self._finish(job_id, "error", error=exc.message, message=exc.message)
        except Exception as exc:                                        # noqa: BLE001
            sys.stderr.write(traceback.format_exc())
            self._clean_failed(work, entry)
            msg = (f"The download failed unexpectedly ({_one_line(exc)}). Press Download to try "
                   "again; the server's log has the details.")
            self._finish(job_id, "error", error=msg, message=msg)

    @contextlib.contextmanager
    def _heavy_gate(self, job_id: str, ctl):
        if not self._heavy.acquire(blocking=False):
            self._update(job_id, message="Waiting for another example to finish converting")
            while not self._heavy.acquire(timeout=0.5):
                self._check(ctl)
        try:
            yield
        finally:
            self._heavy.release()

    def _keep_source_only(self, job_id: str, work: str) -> None:
        """After a conversion: the .h5ad the dataset records as its source
        stays where it is, and the archive and every other extracted file go."""
        with self._cond:
            h5ad = (self._jobs[job_id].get("describe") or {}).get("h5ad")
        keep = os.path.realpath(h5ad) if h5ad and os.path.isfile(h5ad) else None
        if keep is None or not keep.startswith(os.path.realpath(work) + os.sep):
            _remove(work)
            return
        for dirpath, dirnames, filenames in os.walk(work, topdown=False):
            for f in filenames:
                p = os.path.join(dirpath, f)
                if os.path.realpath(p) != keep:
                    _remove(p)
            for d in dirnames:
                with contextlib.suppress(OSError):
                    os.rmdir(os.path.join(dirpath, d))

    def _clean_cancelled(self, work: str, entry: dict) -> None:
        """A cancelled job leaves nothing: no .part, no extracted folder, and no
        archive unless PV_EXAMPLES_KEEP keeps it."""
        final = os.path.join(work, entry["zip"])
        for p in (final + ".part", final + ".part.json", os.path.join(work, "extract")):
            _remove(p)
        if not self.keep:
            for p in (final, final + ".verified"):
                _remove(p)
        with contextlib.suppress(OSError):
            os.rmdir(work)

    def _clean_failed(self, work: str, entry: dict, discard: bool = False) -> None:
        """After an error the verified archive and a .part stay for the next
        try, unless `discard` (what arrived is not the archive, or is damaged
        or unsafe); the extracted folder goes unless PV_EXAMPLES_KEEP keeps it."""
        if not self.keep:
            _remove(os.path.join(work, "extract"))
        if discard:
            self._discard(os.path.join(work, entry["zip"]))
        with contextlib.suppress(OSError):
            os.rmdir(work)

    # ---- download ------------------------------------------------------------------

    def _verified(self, final: str, entry: dict):
        """The md5 of an archive an earlier job downloaded and verified, when it
        is still the catalog's; else None."""
        try:
            with open(final + ".verified", encoding="utf-8") as f:
                info = json.load(f)
            size = os.path.getsize(final)
        except (OSError, ValueError):
            return None
        want = _md5_text(entry.get("md5"))
        md5 = _md5_text(info.get("md5")) if isinstance(info, dict) else None
        if md5 is None or info.get("size") != size or (want and want != md5):
            return None
        if isinstance(entry.get("size"), int) and entry["size"] != size:
            return None
        return md5

    def _download(self, job_id: str, ctl, entry: dict, url: str, work: str):
        """(the complete archive's path, its md5, the md5 the server sent or None)."""
        self._phase(job_id, "download", "Connecting")
        try:
            os.makedirs(work, exist_ok=True)
        except OSError as exc:
            raise ExampleError(f"The download folder {work} could not be made "
                               f"({exc.strerror or exc}).")
        final = os.path.join(work, entry["zip"])
        part = final + ".part"
        known = self._verified(final, entry)
        if known:
            size = os.path.getsize(final)
            self._update(job_id, bytes=size, total=size, fraction=SPANS["download"][1],
                         message="Using the archive downloaded earlier")
            return final, known, None
        # What else is here is left from an interrupted job, but for a .part of
        # this same archive, which is resumed.
        want = {"url": url, "md5": _md5_text(entry.get("md5")), "size": entry.get("size")}
        try:
            with open(part + ".json", encoding="utf-8") as f:
                had = json.load(f)
        except (OSError, ValueError):
            had = None
        keep = {part, part + ".json"} if isinstance(had, dict) and \
            {k: had.get(k) for k in want} == want else set()
        for nm in os.listdir(work):
            if os.path.join(work, nm) not in keep:
                _remove(os.path.join(work, nm))
        etag = had.get("etag") if keep and isinstance(had, dict) else None
        with open(part + ".json", "w", encoding="utf-8") as f:
            json.dump({**want, "etag": etag}, f)

        md5 = hashlib.md5()
        offset = self._rehash(job_id, ctl, part, md5) if os.path.isfile(part) else 0
        sent = None
        attempt = 0
        parts = urllib.parse.urlparse(url)
        is_file = parts.scheme.lower() == "file"
        # Who sent what arrived, for the sentence when it is not the archive.
        label = urllib.request.url2pathname(parts.path) if is_file else (parts.hostname or "The server")
        while True:
            self._check(ctl)
            try:
                resp = self._open(url, offset, etag)
                if resp is not None and resp.start not in (0, offset):
                    with contextlib.suppress(Exception):
                        resp.body.close()
                    resp = None
                if resp is None or resp.start != offset:
                    # The server sends the archive from its start (it ignored the
                    # Range, or the .part is no prefix of it): start over.
                    md5 = hashlib.md5()
                    offset = 0
                    open(part, "wb").close()
                    if resp is None:
                        attempt += 1
                        if attempt > RETRIES:
                            raise ExampleError("The server would not send the archive from its "
                                               "start. Press Download to try again.")
                        continue
                if resp.md5:
                    sent = resp.md5
                if resp.etag and resp.etag != etag:
                    etag = resp.etag
                    with open(part + ".json", "w", encoding="utf-8") as f:
                        json.dump({**want, "etag": etag}, f)
                total = resp.total if resp.total is not None else entry.get("size")
                try:
                    self._check_size(entry, resp.total, label)
                    free = shutil.disk_usage(work).free
                    if total is not None and total - offset + DISK_MARGIN > free:
                        raise ExampleError(f"Not enough free disk space for the download: it needs "
                                           f"{_size_text(total - offset)} and {_size_text(free)} "
                                           f"are free in {work}.", reason="disk")
                except BaseException:
                    with contextlib.suppress(Exception):
                        resp.body.close()
                    raise
                self._update(job_id, total=total, bytes=offset,
                             message="Resuming the download" if offset else "Downloading")
                offset = self._stream(job_id, ctl, resp, part, md5, offset, total, label, is_file)
                if total is not None and offset < total:
                    raise _Interrupted("the connection closed before the end")
                break
            except _Interrupted as exc:
                if ctl["cancel"].is_set():
                    raise _Cancelled()
                attempt += 1
                if attempt > RETRIES:
                    raise ExampleError(f"The download stopped and could not be resumed ({exc}). "
                                       "Check the internet connection and press Download again: "
                                       "it continues where it stopped.", reason="network")
                delay = min(30, 2 ** (attempt - 1))
                self._update(job_id, speed=0.0, message=f"The connection dropped ({exc}); "
                                                        f"trying again in {delay} s")
                if ctl["cancel"].wait(delay):
                    raise _Cancelled()
                offset = os.path.getsize(part) if os.path.isfile(part) else 0
        os.replace(part, final)
        _remove(part + ".json")
        return final, md5.hexdigest(), sent

    def _rehash(self, job_id, ctl, part, md5) -> int:
        """Feed the .part an earlier job left into `md5`; its size."""
        size = os.path.getsize(part)
        self._update(job_id, bytes=size, message=f"Checking the {_size_text(size)} downloaded earlier")
        with open(part, "rb") as f:
            while True:
                self._check(ctl)
                buf = f.read(CHUNK)
                if not buf:
                    break
                md5.update(buf)
        return size

    @staticmethod
    def _check_size(entry: dict, total, host: str) -> None:
        """What the server offers has the catalog's size, when both are known."""
        want = entry.get("size")
        if isinstance(want, int) and total is not None and total != want:
            raise _not_the_archive(f"{host} offered {total:,} bytes where the archive has {want:,}")

    def _open(self, url: str, offset: int, etag=None):
        """The archive from byte `offset` on (or from 0 when the server ignores a
        Range), or None when the server refuses the Range (416)."""
        parts = urllib.parse.urlparse(url)
        if parts.scheme.lower() == "file":
            path = urllib.request.url2pathname(parts.path)
            try:
                f = open(path, "rb")
            except OSError as exc:
                raise ExampleError(f"The archive {path} could not be opened "
                                   f"({exc.strerror or exc}).")
            size = os.fstat(f.fileno()).st_size
            start = offset if offset <= size else 0
            f.seek(start)
            return _Response(f, size, None, None, start)
        host = parts.hostname or "The server"
        headers = {"User-Agent": USER_AGENT}
        if offset:
            headers["Range"] = f"bytes={offset}-"
            if etag:
                headers["If-Range"] = etag
        try:
            resp = _opener(parts.hostname).open(urllib.request.Request(url, headers=headers),
                                                timeout=TIMEOUT_S)
        except urllib.error.HTTPError as exc:
            code, why = exc.code, exc.reason
            got = exc.headers or {}
            whole = re.match(r"bytes\s+\*/(\d+)", got.get("Content-Range") or "")
            page = _is_html(got.get("Content-Type"))
            exc.close()
            if code == 416 and offset:
                if whole and int(whole.group(1)) == offset:
                    # The .part is the whole archive already.
                    return _Response(io.BytesIO(b""), offset, None, None, offset)
                return None
            if code == 429 or (code == 403 and page):
                raise _not_the_archive(f"{host} answered HTTP {code} ({why})"
                                       + (" with a web page" if page else ""))
            if code == 408 or code >= 500:
                raise _Interrupted(f"HTTP {code} {why}")
            hint = (" The record may not be published yet, or the catalog names a file it does "
                    "not hold." if code in (403, 404, 410) else "")
            raise ExampleError(f"The archive could not be downloaded: {host} answered "
                               f"HTTP {code} ({why}).{hint}", reason="http")
        except (OSError, http.client.HTTPException) as exc:
            raise _Interrupted(_reason(exc))
        if _is_html(resp.headers.get("Content-Type")):
            resp.close()
            raise _not_the_archive(f"{host} answered with a web page")
        length = resp.headers.get("Content-Length")
        length = int(length) if length and length.isdigit() else None
        if resp.status == 206:
            m = re.match(r"bytes\s+(\d+)-(\d+)/(\d+|\*)", resp.headers.get("Content-Range") or "")
            if not m:
                resp.close()
                return None
            start = int(m.group(1))
            total = int(m.group(3)) if m.group(3) != "*" else None
        else:
            start, total = 0, length
        return _Response(resp, total, sent_md5(resp.headers, partial=resp.status == 206),
                         resp.headers.get("ETag"), start)

    def _stream(self, job_id, ctl, resp, part, md5, offset, total, label, is_file) -> int:
        """Copy the answer into the .part; the bytes on disk after it. An archive
        read from its start must begin as a zip does ("PK"): a web page in its
        place is refused before a byte of it is written."""
        samples = deque([(time.monotonic(), offset)])
        last = 0.0
        head = b"" if offset == 0 else None
        # read1: what has arrived, at most CHUNK. read(CHUNK) would wait for the
        # whole CHUNK, so progress and a cancel would wait for it too.
        read = getattr(resp.body, "read1", None) or resp.body.read
        with self._cond:
            ctl["stream"] = resp.body
        try:
            with open(part, "ab" if offset else "wb") as out:
                while True:
                    self._check(ctl)
                    try:
                        buf = read(CHUNK)
                    except Exception as exc:                            # noqa: BLE001
                        if ctl["cancel"].is_set():
                            raise _Cancelled()
                        if isinstance(exc, (OSError, http.client.HTTPException, ValueError)):
                            raise _Interrupted(_reason(exc))
                        raise
                    if not buf:
                        break
                    if head is not None:
                        head += buf[:4]
                        if len(head) >= 2:
                            if not head.startswith(b"PK"):
                                what = ("a web page" if head.lstrip()[:1] == b"<"
                                        else "a file that is not a zip archive")
                                raise _not_the_archive(f"{label} sent {what}", zenodo=not is_file)
                            head = None
                    try:
                        out.write(buf)
                    except OSError as exc:
                        raise ExampleError(f"Writing the download failed ({exc.strerror or exc}).")
                    md5.update(buf)
                    offset += len(buf)
                    now = time.monotonic()
                    samples.append((now, offset))
                    while len(samples) > 2 and now - samples[0][0] > SPEED_WINDOW_S:
                        samples.popleft()
                    if now - last >= 0.1:
                        last = now
                        t0, b0 = samples[0]
                        self._update(job_id, bytes=offset,
                                     speed=round((offset - b0) / (now - t0), 1) if now > t0 else 0.0,
                                     fraction=self._within("download", offset / total) if total else 0.0)
        finally:
            with self._cond:
                ctl["stream"] = None
            with contextlib.suppress(Exception):
                resp.body.close()
        if ctl["cancel"].is_set():
            raise _Cancelled()
        self._update(job_id, bytes=offset,
                     fraction=self._within("download", offset / total) if total else 0.0)
        return offset

    # ---- verify ---------------------------------------------------------------------

    def _verify(self, job_id, ctl, entry, archive, md5, sent) -> None:
        self._phase(job_id, "verify", "Checking the archive")
        self._check(ctl)
        size = os.path.getsize(archive)
        want, whose = _md5_text(entry.get("md5")), "the catalog lists"
        if want is None and sent:
            want, whose = sent, "the server sent"
        if isinstance(entry.get("size"), int) and entry["size"] != size:
            self._discard(archive)
            raise _not_the_archive(f"What arrived has {size:,} bytes where the archive has "
                                   f"{entry['size']:,}")
        if want and md5 != want:
            self._discard(archive)
            raise ExampleError(f"The downloaded archive is damaged: its md5 checksum does not "
                               f"match the one {whose}. Press Download to fetch it again.",
                               reason="damaged")
        if not zipfile.is_zipfile(archive):
            self._discard(archive)
            raise _not_the_archive("What arrived is not a zip archive")
        if not want:
            self._warn(job_id, "No checksum is published for this archive, so only its zip "
                               "structure was checked.")
        with open(archive + ".verified", "w", encoding="utf-8") as f:
            json.dump({"md5": md5, "size": size}, f)
        self._update(job_id, fraction=SPANS["verify"][1])

    @staticmethod
    def _discard(archive: str) -> None:
        for p in (archive, archive + ".verified", archive + ".part", archive + ".part.json"):
            _remove(p)

    # ---- extract --------------------------------------------------------------------

    def _extract(self, job_id, ctl, entry, archive, work) -> str:
        """The folder the archive holds (extract/<slug>/), or the extraction
        folder itself when the archive has no such folder."""
        self._phase(job_id, "extract", "Opening the archive")
        dest = os.path.join(work, "extract")
        _remove(dest)
        try:
            with zipfile.ZipFile(archive) as zf:
                members = safe_members(zf.infolist())
                total = sum(info.file_size for _, info in members if not info.is_dir())
                size = os.path.getsize(archive)
                if total > MAX_RATIO * max(size, 1) + (64 << 20):
                    raise ExampleError(f"The archive would expand from {_size_text(size)} to "
                                       f"{_size_text(total)}, far more than an example holds; it "
                                       "was not extracted.", reason="unsafe")
                free = shutil.disk_usage(work).free
                if total + DISK_MARGIN > free:
                    raise ExampleError(f"Not enough free disk space to extract the archive: it "
                                       f"needs {_size_text(total)} and {_size_text(free)} are free "
                                       f"in {work}.", reason="disk")
                os.makedirs(dest)
                for parts, info in members:
                    if info.is_dir():
                        os.makedirs(os.path.join(dest, *parts), exist_ok=True)
                files = [(p, i) for p, i in members if not i.is_dir()]
                done, last = 0, 0.0
                for n, (parts, info) in enumerate(files, 1):
                    self._check(ctl)
                    target = os.path.join(dest, *parts)
                    os.makedirs(os.path.dirname(target), exist_ok=True)
                    self._update(job_id, message=f"Extracting {'/'.join(parts)} ({n} of {len(files)})")
                    left = info.file_size
                    with zf.open(info) as src, open(target, "xb") as out:
                        while True:
                            self._check(ctl)
                            buf = src.read(CHUNK)
                            if not buf:
                                break
                            if len(buf) > left:
                                raise zipfile.BadZipFile(f"{'/'.join(parts)} holds more than "
                                                         "its header declares")
                            left -= len(buf)
                            out.write(buf)
                            done += len(buf)
                            now = time.monotonic()
                            if now - last >= 0.1:
                                last = now
                                self._update(job_id, fraction=self._within("extract", done / total)
                                             if total else 0.0)
        except (zipfile.BadZipFile, zlib.error, EOFError) as exc:
            self._discard(archive)
            raise ExampleError(f"The downloaded archive is damaged ({_one_line(exc)}). Press "
                               "Download to fetch it again.", reason="damaged")
        except OSError as exc:
            raise ExampleError(f"Extracting the archive failed ({exc.strerror or exc}).",
                               reason="disk")
        except ExampleError as exc:
            if exc.reason == "unsafe":
                self._discard(archive)
            raise
        self._update(job_id, fraction=SPANS["extract"][1])
        source = os.path.join(dest, entry["slug"])
        return source if os.path.isdir(source) else dest

    # ---- the script -------------------------------------------------------------------

    def _load_script(self, slug: str):
        return load_script(self.scripts_dir, slug)

    def kill_conversions(self) -> None:
        """Kill every running conversion's process with its pool, waiting for
        nothing: the server is closing. A copy, not the lock, since a signal
        handler may run this while a thread holds the lock."""
        self._closing = True
        for proc in list(self._procs.values()):
            _kill_tree(proc)

    def _describe(self, job_id, ctl, module, source, work) -> None:
        self._phase(job_id, "describe", "Reading what the archive holds")
        try:
            desc = module.describe(source)
        except Exception as exc:                                        # noqa: BLE001
            sys.stderr.write(traceback.format_exc())
            raise ExampleError(f"The example's script could not read the archive "
                               f"({_one_line(exc)}). The server's log has the details.",
                               reason="script")
        if not isinstance(desc, dict) or not desc.get("h5ad"):
            raise ExampleError("The example's script named no .h5ad file to convert.",
                               reason="script")
        h5ad = os.path.abspath(str(desc["h5ad"]))
        if not _inside(h5ad, work):
            raise ExampleError("The example's script names a file outside the archive "
                               f"({os.path.basename(h5ad)}).", reason="script")
        if not os.path.exists(h5ad):
            raise ExampleError(f"The archive holds no {os.path.basename(h5ad)}, which the "
                               "example's script reads.", reason="script")
        self._check(ctl)
        out = dict(desc)
        self._update(job_id, message=f"Inspecting {os.path.basename(h5ad)}")
        intro = None
        try:
            if os.path.isdir(h5ad):
                from backend import spatialstore
                intro = spatialstore.introspect_store(h5ad)
            else:
                from backend.introspect import introspect
                intro = introspect(h5ad)
        except Exception as exc:                                        # noqa: BLE001
            sys.stderr.write(traceback.format_exc())
            out["introspection_error"] = (f"{os.path.basename(h5ad)} could not be inspected "
                                          f"({_one_line(exc)}).")
            self._warn(job_id, out["introspection_error"])
        out["introspection"] = intro
        self._update(job_id, fraction=self._within("describe", 0.7))
        schema = desc.get("schema") if isinstance(desc.get("schema"), dict) else {}
        tx = schema.get("transcripts") if isinstance(schema.get("transcripts"), dict) else None
        if tx and tx.get("path"):
            self._check(ctl)
            table = os.path.abspath(str(tx["path"]))
            self._update(job_id, message=f"Inspecting {os.path.basename(table)}")
            try:
                if not _inside(table, work):
                    raise ValueError("the table is outside the archive")
                from backend.transcripts import introspect_table
                info = introspect_table(table, cell_extent=_cell_extent(intro, schema))
                with contextlib.suppress(Exception):
                    from backend import spatialstore
                    info["suggested"].update(spatialstore.points_suggestion(table))
                out["transcripts"] = info
            except Exception as exc:                                    # noqa: BLE001
                sys.stderr.write(traceback.format_exc())
                out["transcripts_error"] = (f"{os.path.basename(table)} could not be inspected "
                                            f"({_one_line(exc)}).")
                self._warn(job_id, out["transcripts_error"])
        self._update(job_id, describe=_plain(out), has_describe=True,
                     fraction=SPANS["describe"][1])

    def _convert(self, job_id, slug, source):
        """(the dataset's name, run()'s result) once the script has built it, in a
        process of its own (_convert_child says why). Its progress goes into the
        job; its manifest-lock and name requests are served here."""
        last = [0.0]

        def progress(pct, msg=""):
            text = str(msg if msg is not None else "")
            try:
                p = max(0.0, min(100.0, float(pct)))
            except (TypeError, ValueError):
                p = None
            print(f"  [example {slug}] [{int(p or 0):3d}%] {text}", flush=True)
            fields = {}
            if p is not None:
                fields["fraction"] = self._within("convert", p / 100.0)
            if "WARN:" in text:
                self._warn(job_id, " ".join(text.split()))
            elif text.strip():
                with self._cond:
                    cancelling = self._jobs[job_id]["cancel_requested"]
                fields["message"] = (("Stopping when the conversion is done: " if cancelling
                                      else "") + text.strip())
            now = time.monotonic()
            if fields and (now - last[0] >= 0.05 or "message" in fields):
                last[0] = now
                self._update(job_id, **fields)

        if self._closing:
            raise ExampleError("The server is closing, so the conversion did not start. The "
                               "downloaded archive is kept: press Download again once it is "
                               "running.", reason="convert")
        ctx = multiprocessing.get_context("spawn")
        here, there = ctx.Pipe()
        # Not a daemon: a daemonic process may not start the pools a build forks.
        proc = ctx.Process(target=_convert_child, args=(there, self.scripts_dir, slug, source, self.root),
                           name=f"example-{slug[:32]}")
        proc.start()
        there.close()
        with self._cond:
            self._procs[job_id] = proc
        if self._closing:                    # closed while it started
            _kill_tree(proc)
        claimed, locked = [], False
        out = err = None
        try:
            while True:
                if not here.poll(0.5):
                    if not proc.is_alive():
                        break
                    continue
                try:
                    msg = here.recv()
                except (EOFError, OSError):
                    break
                kind = msg[0]
                if kind == "progress":
                    progress(msg[1], msg[2])
                elif kind == "lock":
                    if self.manifest_lock is not None:
                        self.manifest_lock.acquire()
                    locked = True
                    here.send("locked")
                elif kind == "unlock":
                    if locked and self.manifest_lock is not None:
                        self.manifest_lock.release()
                    locked = False
                elif kind == "name":
                    name = msg[1]
                    held = self._claim(name, job_id) if self._claim is not None else None
                    if held is None:
                        if self._claim is not None:
                            claimed.append(name)
                        here.send("ok")
                    else:
                        here.send(f"The dataset name {name!r} is busy ({held.get('reason')}); "
                                  "press Download again when that has finished.")
                elif kind == "done":
                    out = msg[1]
                    break
                elif kind == "error":
                    err = ExampleError(msg[1], reason=msg[2] if len(msg) > 2 else "convert")
                    break
        finally:
            if locked and self.manifest_lock is not None:
                self.manifest_lock.release()
            proc.join(timeout=60)
            if proc.is_alive():
                _kill_tree(proc)
                proc.join(timeout=10)
            with self._cond:
                self._procs.pop(job_id, None)
            here.close()
            if self._release is not None:
                for name in claimed:
                    with contextlib.suppress(Exception):
                        self._release(name, job_id)
        if err is not None:
            raise err
        if out is None:
            raise ExampleError(f"The conversion stopped without an answer (exit code "
                               f"{proc.exitcode}). The downloaded archive is kept, so pressing "
                               "Download again retries without downloading it; the server's log "
                               "has the details.", reason="convert")
        name = out.get("dataset") if isinstance(out, dict) else None
        if not name and isinstance(out, dict) and out.get("out_dir"):
            name = os.path.basename(os.path.normpath(str(out["out_dir"])))
        if not (isinstance(name, str) and _DATASET_RE.match(name) and not name.startswith(".")
                and os.path.isfile(os.path.join(self.datasets_dir, name, "meta.json"))):
            raise ExampleError("The conversion ended without a dataset in the datasets folder. "
                               "The server's log has the details.", reason="convert")
        return name, _plain(out.get("result")) if isinstance(out, dict) else None
