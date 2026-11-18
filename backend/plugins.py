"""The installed tools, the online store, the install job, and the run driver.

`plugins/<id>/` is the whole database. One directory per installed tool,
holding the bundle exactly as it was published, the tool's own pixi
environment when it has one (`.pixi/`), and two sidecars written here:
`.pv_source.json` (where it came from, when, and how it was installed) and
`.pv_report.json` (the gates' verdict at the moment it was installed). There
is deliberately no index file — an index is a second copy of "what is
installed" and would be the one that goes stale, and copying a tool's
directory in by hand works. Anything this module cannot read off the
directory itself is recovered from the filesystem (a hand-copied tool gets its
mtime as its install date) rather than invented.

The tool SDK (`pointillviz_tool`, vendored in sdk/) does the work: it reads
manifests and bundles, builds environments with pixi, runs the gates, and
starts and cancels runs. This module decides where tools live and which
environment each one runs in, and backs the /api/plugins routes in serve.py.

Where a tool runs (its install `mode`)
--------------------------------------
  * own:    its own pixi environment, built from its pixi.lock inside its
            folder, so that uninstalling it removes the environment too;
  * shared: PointillViz's own pixi environment, into which its requirements
            were merged (the feature `tool-<id>` of the app's pixi.toml);
  * app:    PointillViz's environment as it is, for a tool without a
            pixi.toml.

Install is a swap
-----------------
A background job, one at a time: get the bundle (from the registry, checked
against the sha256 the index publishes, or from an upload), unpack it as
`plugins/.<id>.incoming`, move the installed version aside to
`plugins/.<id>.retired`, move the new one into place, build its environment
there (a pixi environment cannot be moved once built), and run the gates
through the launcher it will run with, on the CPU. Only then are the sidecars
written and the retired version deleted; any failure deletes the new version
and puts the retired one back. The loader skips dotted names, so a
half-unpacked or retired folder is never a listed tool. The new version
carries `.pv_installing` until its sidecars are written, so an install that a
stopped server left half done is undone when the server starts again
(`recover_installs`).

Running is a subprocess, never a thread
---------------------------------------
`pointillviz_tool.launch` starts every run in its own process group, which
`cancel(run_id)` kills whole. There is no time or memory limit: how long a
tool takes is its author's business, and the person who started it can stop it.
"""

from __future__ import annotations

import base64
import datetime
import functools
import hashlib
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

from pointillviz_tool import bundle, envs, launch
from pointillviz_tool import manifest as tool_manifest
from pointillviz_tool import validate as gates
from pointillviz_tool.dataset import PluginError
from pointillviz_tool.manifest import ManifestError
# The manifest's own id pattern, imported rather than restated: the directory
# name and the manifest id are the same string, so a second copy of the rule
# would be the copy that drifts — and this one is also the path guard.
from pointillviz_tool.manifest import _ID_RE as _PLUGIN_ID_RE

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_DEFAULT_PLUGINS_DIR = os.path.join(ROOT, "plugins")
#: PointillViz's own pixi workspace: what a shared install edits.
APP_MANIFEST = os.path.join(ROOT, "pixi.toml")


def plugins_dir() -> str:
    """Where installed tools live, re-read from the environment each call.

    Per call rather than frozen at import so that `POINTILLVIZ_PLUGINS_DIR` set
    by a test (or by a second server sharing this checkout) takes effect
    regardless of when `backend.plugins` first got imported. Import order is
    not something a caller should have to reason about to avoid writing into
    the real `plugins/`.
    """
    return os.path.abspath(os.environ.get("POINTILLVIZ_PLUGINS_DIR")
                           or _DEFAULT_PLUGINS_DIR)


#: The directory as it stood at import — for messages and for callers that just
#: want the default location. Every operation below calls `plugins_dir()`.
PLUGINS_DIR = plugins_dir()

#: The registry's index, which the Tools tab's store lists and installs from.
DEFAULT_REGISTRY_URL = ("https://raw.githubusercontent.com/lamanno-epfl/"
                        "pointillviz-registry/main/index.json")
#: How long a fetched index is reused: the store is read each time the Tools
#: tab shows it, and a newly published tool takes minutes to reach the CDN
#: anyway. The store's refresh button reads it again regardless.
INDEX_TTL_S = 300
#: How long a store tool's card art is reused. Cached under the tool's version
#: as well as its address, so a new release brings its new art at once; a
#: refresh of the store forgets them all.
PREVIEW_TTL_S = 3600
#: Pieces of card art kept at once: a registry's worth, with room.
MAX_CACHED_PREVIEWS = 64
#: Per network read, not for the whole transfer: long enough for a slow link
#: to answer, short enough that a dead one does not look like a slow install.
REGISTRY_TIMEOUT_S = 30.0
MAX_INDEX_BYTES = 4 * 1024 * 1024
#: Ceiling on a downloaded bundle. Far above what `bundle.extract` accepts, so
#: the bundle rules, not this, are what refuse a large tool; this only stops a
#: broken or hostile server streaming until the server runs out of memory.
MAX_DOWNLOAD_BYTES = 200 * 1024 * 1024
MAX_README_BYTES = 200 * 1024
#: Per file, for the "read the source before you trust it" panel. A tool that
#: ships a 200 kB module has already lost the reader; the cap is there so one
#: pathological file cannot make the panel unopenable.
MAX_SOURCE_BYTES = 200 * 1024
#: Ceiling on a tool's card art, the bundle rule's own: the slot it lands in
#: is 86 px wide, so anything near this is a mistake rather than a picture.
#: Checked here again for a tool copied in by hand. Refused, not truncated:
#: half an SVG is not an image, and the card already has a glyph to fall back
#: to.
MAX_PREVIEW_BYTES = bundle.MAX_PREVIEW_BYTES
#: Lines an install job keeps: pixi reports every package it fetches.
MAX_JOB_LOG_LINES = 400
#: Finished install jobs remembered for /api/plugins/jobs.
MAX_JOBS = 50
MODES = ("own", "shared", "app")
#: The device a run is asked for, as the API names it -> as the SDK names it.
DEVICES = {"cpu": "cpu", "gpu": "cuda"}

# .svg is art rather than source: the card renders it, and a reader checking
# what a tool DOES is not helped by scrolling past circles. pixi.lock is
# written by pixi, not by the author, and pixi.toml already says what it pins.
_TEXT_SUFFIXES = bundle.ALLOWED_SUFFIXES - {".png", ".svg", ".lock"}
# One install, uninstall or re-validation at a time. Each of them renames tool
# folders, and a shared install also edits PointillViz's pixi.toml: two at once
# would race on both.
_INSTALL_LOCK = threading.Lock()
#: Marks a tool folder whose install has not finished: {mode, previous}.
_INSTALLING = ".pv_installing"
_JOBS: dict = {}
_JOBS_LOCK = threading.Lock()
_INDEX_CACHE: dict = {}           # index location -> (fetched at, index)
_INDEX_LOCK = threading.Lock()
_PREVIEW_CACHE: dict = {}         # (preview location, version) -> (fetched at, bytes)
_PREVIEW_LOCK = threading.Lock()
# What an SVG document may hold before its <svg> element: an XML declaration,
# comments, a doctype without an internal subset, and whitespace.
_SVG_START = re.compile(rb"(?:\s|<\?xml[^>]*\?>|<!--.*?-->|<!DOCTYPE[^>\[]*>)*<svg[\s>/]",
                        re.S | re.I)


# ===========================================================================
# The installed tools
# ===========================================================================
def list_plugins(meta: dict = None) -> list:
    """Every installed tool, read off the directory itself on every call.

    Each entry is the NORMALISED manifest (so the viewer's form generator sees
    exactly what `pointillviz_tool.manifest.validate` produced) plus
    `installed_at`, `source`, `mode`, `language` and `has_preview`. With
    `meta`, each entry also carries `available` and `reason` from
    `check_requires`, which is the sentence the Tools tab shows in place of a
    greyed-out button with no explanation.
    """
    root = plugins_dir()
    out = []
    for name in (sorted(os.listdir(root)) if os.path.isdir(root) else []):
        path = os.path.join(root, name)
        # `.gitkeep` is not a tool and `.<id>.incoming` is a half-finished
        # install. Skipping every dotted name is what makes the staging
        # directory invisible to the loader — the whole point of using one.
        if name.startswith(".") or not os.path.isdir(path):
            continue
        entry = _entry(path, name)
        if meta is not None:
            if entry.get("error"):
                # The same shape as a healthy row, so the viewer has one code
                # path: a tool whose manifest will not parse is certainly not
                # runnable, and saying so beats an entry with no verdict.
                entry["available"] = False
                entry["reason"] = f"cannot be read: {entry['error']}"
            elif entry["mode"] == "shared" and app_manifest() is None:
                entry["available"] = False
                entry["reason"] = ("was installed into PointillViz's pixi environment, "
                                   "which this server is not running in. Start "
                                   "PointillViz with `pixi run serve`.")
            else:
                reason = tool_manifest.check_requires(entry, meta)
                entry["available"] = not reason
                entry["reason"] = reason
        out.append(entry)
    return out


def _entry(path: str, name: str) -> dict:
    side = _sidecar(path)
    try:
        entry = dict(tool_manifest.load(path))
        entry["language"] = tool_manifest.language(entry)
    except (ManifestError, OSError) as exc:
        # Reported, not skipped. A tool whose manifest stopped parsing is still
        # installed, still on disk and still the thing the user has to remove;
        # a row that silently vanishes leaves them with a directory they cannot
        # see and an id they cannot uninstall.
        entry = {"id": name, "name": name, "version": "", "error": str(exc)}
    entry.update(side)
    # A flag, not the bytes, because the card wants a URL to point an <img>
    # at and a list of twenty tools must not carry twenty pictures. Outside the
    # try above: a tool whose manifest will not parse still has its art.
    entry["has_preview"] = _preview_path(path) is not None
    return entry


def _sidecar(path: str) -> dict:
    """{source, installed_at, mode} from `.pv_source.json`, or the filesystem."""
    rec = {}
    try:
        with open(os.path.join(path, ".pv_source.json"), "r", encoding="utf-8") as fh:
            rec = json.load(fh)
    except (OSError, ValueError):
        pass
    if not isinstance(rec, dict):
        rec = {}
    # No sidecar means the directory was copied in by hand, which is
    # supported. The mtime is then the only honest answer to "when did this
    # appear", and "local" the only honest answer to "from where".
    try:
        installed_at = str(rec.get("installed_at") or _iso(os.path.getmtime(path)))
    except OSError:
        installed_at = ""
    mode = rec.get("mode")
    if mode not in MODES or (mode != "app" and not envs.has_pixi(path)):
        # No usable recorded mode (a tool copied in by hand): a tool that brings
        # a pixi.toml gets its own environment, built on its first run.
        mode = "own" if envs.has_pixi(path) else "app"
    return {"source": rec.get("source") or {"kind": "local"},
            "installed_at": installed_at, "mode": mode}


def _iso(ts: float) -> str:
    return (datetime.datetime.fromtimestamp(ts, datetime.timezone.utc)
            .replace(microsecond=0).isoformat())


def _plugin_dir(pid: str) -> str:
    """The directory for `pid`, or raise. Validates BEFORE joining anything.

    The id is checked against the manifest's id pattern, which admits no dot,
    slash or backslash — so `"../../backend"` is refused as a malformed id
    rather than turned into a path this function would then have to prove is
    inside `plugins/`. Rejecting the name is a check that cannot be defeated by
    symlinks, normalisation or a case-insensitive filesystem; a containment
    test on the joined path can.
    """
    _check_id(pid)
    path = os.path.join(plugins_dir(), pid)
    if not os.path.isdir(path):
        raise PluginError("unknown_plugin", f"No tool named {pid!r} is installed.")
    return path


def _check_id(pid) -> str:
    if not isinstance(pid, str) or not _PLUGIN_ID_RE.fullmatch(pid):
        raise PluginError("bad_id", f"{pid!r} is not a valid tool id.")
    return pid


def read_source(pid: str) -> dict:
    """{manifest, files:[{name, code, truncated}]} — the whole bundle, readable.

    A tool is arbitrary code that runs on this computer with the server's
    privileges, so the only real protection is a person reading it first. That
    is only possible if reading it is one click and not "find the directory on
    the server". Binary files are omitted rather than base64'd: nothing in the
    panel could show them, and a preview PNG is not what anyone is checking.
    """
    path = _plugin_dir(pid)
    try:
        manifest = tool_manifest.load(path)
    except (ManifestError, OSError) as exc:
        # A broken tool is exactly when someone wants to read the source, so a
        # manifest that will not parse must not make the source unreadable.
        manifest = {"id": pid, "error": str(exc)}
    files = []
    for rel, full in bundle.files(path):
        if os.path.splitext(rel)[1].lower() in _TEXT_SUFFIXES:
            files.append(_read_text(full, rel))
    entry = manifest.get("entry") or "tool.py"
    # The entry file first: the question this panel is opened to answer is
    # "what does this thing run", and that file is the answer.
    files.sort(key=lambda f: (0 if f["name"] == entry else
                              1 if f["name"] == "plugin.json" else 2, f["name"]))
    return {"manifest": manifest, "files": files}


def _read_text(full: str, rel: str) -> dict:
    try:
        with open(full, "rb") as fh:
            blob = fh.read(MAX_SOURCE_BYTES + 1)
    except OSError as exc:
        return {"name": rel, "code": f"(unreadable: {exc})", "truncated": False}
    truncated = len(blob) > MAX_SOURCE_BYTES
    # errors="replace": a source file with a stray byte still has to be
    # readable here, and refusing to show it would hide the very thing a
    # suspicious reader came for.
    code = blob[:MAX_SOURCE_BYTES].decode("utf-8", "replace")
    if truncated:
        code += f"\n\n… truncated at {MAX_SOURCE_BYTES // 1024} kB …\n"
    return {"name": rel, "code": code, "truncated": truncated}


def _preview_path(plugin_dir: str):
    own = os.path.join(plugin_dir, "preview.svg")
    return own if os.path.isfile(own) and not os.path.islink(own) else None


def read_preview(pid: str) -> bytes:
    """An installed tool's preview.svg.

    The only caller-supplied component of this path is `pid`, and `_plugin_dir`
    has already refused anything that is not a bare id — the basename is a
    literal here, so there is no second traversal surface to guard. The islink
    check is a different risk and not a redundant one: bundles refuse symlinks
    on ingest (`bundle.inspect`), but a directory can also be copied in by
    hand, and a hand-placed `preview.svg -> /etc/shadow` must not become a 200
    with someone's secrets in it.
    """
    path = _preview_path(_plugin_dir(pid))
    if path is None:
        raise PluginError("no_preview", f"{pid} ships no preview.svg.")
    size = os.path.getsize(path)
    if size > MAX_PREVIEW_BYTES:
        raise PluginError("preview_too_large",
                          f"{pid}'s preview.svg is {size // 1024} kB; the limit "
                          f"is {MAX_PREVIEW_BYTES // 1024} kB.")
    with open(path, "rb") as fh:
        return fh.read()


# ===========================================================================
# The machine: GPU, pixi, and whether PointillViz's environment can be shared
# ===========================================================================
def app_manifest():
    """PointillViz's own pixi.toml when this server runs in its environment, else None.

    A tool installed into that environment runs on this server's interpreter,
    so sharing it means something only from inside the environment, which
    `pixi run serve` provides.
    """
    path = envs.app_manifest()
    try:
        if path and os.path.samefile(path, APP_MANIFEST):
            return path
    except OSError:
        pass
    return None


def _app_workspace():
    """PointillViz's pixi.toml, for taking a tool's requirements back out: the
    one this server runs in, else this checkout's own, or None. pixi edits a
    workspace without running in it, so a removal need not wait for
    `pixi run serve`."""
    return app_manifest() or (APP_MANIFEST if os.path.isfile(APP_MANIFEST) else None)


def system_info() -> dict:
    """{gpu, gpu_name, pixi, pixi_version, shared_available, shared_reason, platform}."""
    try:
        exe = envs.pixi_exe()
    except PluginError:
        exe = None
    gpu_name = _gpu_name()
    shared = app_manifest() is not None
    return {"gpu": gpu_name is not None, "gpu_name": gpu_name,
            "pixi": exe is not None, "pixi_version": _pixi_version(exe) if exe else None,
            "shared_available": shared, "shared_reason": None if shared else _shared_reason(),
            "platform": _platform()}


def _shared_reason() -> str:
    """Why tools cannot be installed into PointillViz's environment here."""
    try:
        envs.pixi_exe()
    except PluginError:
        return ("pixi is not installed. Install it from https://pixi.sh, then start "
                "PointillViz with `pixi run serve`.")
    return ("PointillViz is not running in its own pixi environment. Start it with "
            "`pixi run serve` to install tools into that environment.")


@functools.lru_cache(maxsize=1)
def _gpu_name():
    """The first GPU `nvidia-smi` lists, or None. Asked once: a running
    server's GPUs do not come and go."""
    try:
        out = subprocess.run(["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"],
                             capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.SubprocessError):
        return None
    names = [n.strip() for n in out.stdout.splitlines() if n.strip()]
    return names[0] if out.returncode == 0 and names else None


@functools.lru_cache(maxsize=4)
def _pixi_version(exe: str):
    try:
        out = subprocess.run([exe, "--version"], capture_output=True, text=True, timeout=30)
    except (OSError, subprocess.SubprocessError):
        return None
    return out.stdout.strip().rsplit(" ", 1)[-1] or None


def _platform() -> str:
    """This machine in pixi's words (`linux-64`, `osx-arm64`, `win-64`, ...), the
    vocabulary of a tool's `[workspace].platforms`."""
    system = {"linux": "linux", "darwin": "osx", "win32": "win"}.get(sys.platform, sys.platform)
    machine = platform.machine().lower()
    if machine in ("x86_64", "amd64"):
        return f"{system}-64"
    if machine in ("arm64", "aarch64"):
        return f"{system}-{'aarch64' if system == 'linux' else 'arm64'}"
    return f"{system}-{machine}"


# ===========================================================================
# The registry: the online store's index
# ===========================================================================
def registry_url() -> str:
    """The index the store lists: `$POINTILLVIZ_REGISTRY_URL` — an http(s) URL,
    or a local path for offline use and tests — else the public registry."""
    return os.environ.get("POINTILLVIZ_REGISTRY_URL") or DEFAULT_REGISTRY_URL


def _is_url(ref: str) -> bool:
    return urllib.parse.urlparse(ref).scheme in ("http", "https")


def _registry_location() -> str:
    url = registry_url()
    if _is_url(url):
        return url
    path = os.path.abspath(os.path.expanduser(url))
    # A registry folder stands for the index.json inside it.
    return os.path.join(path, "index.json") if os.path.isdir(path) else path


def registry_index(fresh: bool = False) -> dict:
    """The registry's index.json, fetched at most once every INDEX_TTL_S, or
    now when `fresh` (the store's refresh button)."""
    location = _registry_location()
    if not fresh:
        with _INDEX_LOCK:
            hit = _INDEX_CACHE.get(location)
            if hit and time.monotonic() - hit[0] < INDEX_TTL_S:
                return hit[1]
    data = _read(location, MAX_INDEX_BYTES, "The registry index")
    try:
        index = json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as exc:
        raise PluginError("bad_registry", f"The registry index at {location} is not JSON ({exc}).")
    if not isinstance(index, dict) or not isinstance(index.get("tools"), list):
        raise PluginError("bad_registry",
                          f"The registry index at {location} has no list of tools.")
    with _INDEX_LOCK:
        _INDEX_CACHE[location] = (time.monotonic(), index)
    return index


def store_listing(fresh: bool = False) -> dict:
    """{registry_url, tools, placeholders}: the index's tools, each with the
    version installed here (or None), and its "Coming soon" placeholders.

    `fresh` reads the index now and forgets the card art fetched so far, so a
    refresh shows the registry as it is rather than as it was cached."""
    if fresh:
        with _PREVIEW_LOCK:
            _PREVIEW_CACHE.clear()
    index = registry_index(fresh)
    installed = {e["id"]: e.get("version") for e in list_plugins() if not e.get("error")}
    tools = [dict(t, installed_version=installed.get(t.get("id")), **_page_links(t))
             for t in index["tools"] if isinstance(t, dict) and t.get("id")]
    return {"registry_url": registry_url(), "tools": tools,
            "placeholders": index.get("placeholders") or []}


def _page_links(tool: dict) -> dict:
    """A tool's README, preview and source links, made absolute for the viewer.

    An index may give them relative to itself, and only this side knows where
    the index is: the viewer links them as they come. Left alone for an index
    read from a folder, whose files are no link a browser could follow; and a
    link that does not resolve to http(s) is dropped, as `_resolve` refuses it.
    """
    base = _registry_location()
    if not _is_url(base):
        return {}
    out = {}
    for key in ("readme_url", "preview_url", "source_url"):
        ref = tool.get(key)
        if isinstance(ref, str) and ref and not _is_url(ref):
            url = urllib.parse.urljoin(base, ref)
            out[key] = url if _is_url(url) else None
    return out


def store_readme(pid: str) -> str:
    """A registry tool's README, from its `readme_url`."""
    tool = _registry_tool(pid)
    if not tool.get("readme_url"):
        raise PluginError("no_readme", f"{pid} has no README in the registry.")
    url = _resolve(tool["readme_url"])
    return _read(url, MAX_README_BYTES, "The README").decode("utf-8", "replace")


def store_preview(pid: str) -> bytes:
    """A store tool's preview.svg, for the card of a tool that is not installed.

    Fetched here rather than by the page for the reason the index is: the
    browser stays same-origin, and the registry is asked once for every tab.
    The caller names an id and nothing else; the address is the index's own
    `preview_url` for that id, so only a tool the index lists has art to fetch.
    The limits are read_preview's: at most MAX_PREVIEW_BYTES, an SVG and
    nothing else, and from a registry folder a regular file inside that folder,
    never a link out of it.
    """
    tool = _registry_tool(pid)
    ref = tool.get("preview_url")
    if not isinstance(ref, str) or not ref:
        raise PluginError("no_preview", f"{pid} has no preview in the store.")
    location = _resolve(ref)
    key = (location, str(tool.get("version") or ""))
    with _PREVIEW_LOCK:
        hit = _PREVIEW_CACHE.get(key)
        if hit and time.monotonic() - hit[0] < PREVIEW_TTL_S:
            return hit[1]
    if not _is_url(location):
        _check_registry_preview(location, pid)
    data = _read(location, MAX_PREVIEW_BYTES, f"{pid}'s preview")
    if not _SVG_START.match(data[3:] if data.startswith(b"\xef\xbb\xbf") else data):
        raise PluginError("bad_preview", f"{pid}'s preview in the store is not an SVG image.")
    with _PREVIEW_LOCK:
        _PREVIEW_CACHE[key] = (time.monotonic(), data)
        while len(_PREVIEW_CACHE) > MAX_CACHED_PREVIEWS:
            del _PREVIEW_CACHE[next(iter(_PREVIEW_CACHE))]
    return data


def _check_registry_preview(path: str, pid: str) -> None:
    """Refuse a registry folder's preview that is not a regular .svg inside it.

    The index is data, and `../../` in a relative `preview_url` would otherwise
    reach any file this server can read. A link is refused for the reason
    read_preview refuses one: a registry folder is as easy to put together by
    hand as a tool folder is.
    """
    root = os.path.realpath(os.path.dirname(_registry_location()))
    real = os.path.realpath(path)
    if (os.path.splitext(path)[1].lower() != ".svg" or os.path.islink(path)
            or not os.path.isfile(path) or os.path.commonpath([root, real]) != root):
        raise PluginError("no_preview", f"{pid} has no preview in the store.")


def _registry_tool(pid: str) -> dict:
    _check_id(pid)
    for tool in registry_index()["tools"]:
        if isinstance(tool, dict) and tool.get("id") == pid:
            return tool
    raise PluginError("not_in_registry", f"No tool named {pid!r} is in the store.")


def _resolve(ref) -> str:
    """A URL or path from the index, resolved against the index's own location.

    A relative reference resolves against the folder the index is in, so a
    registry folder (index.json beside its bundles and READMEs) works offline.
    An index fetched over the network may only point at http(s): it never gets
    to name a file on this machine.
    """
    ref, base = str(ref or ""), _registry_location()
    if not ref:
        raise PluginError("bad_registry", "The registry index names no file here.")
    if _is_url(ref):
        return ref
    if _is_url(base):
        out = urllib.parse.urljoin(base, ref)
        if not _is_url(out):
            raise PluginError("bad_registry",
                              f"The registry names {ref!r}, which is not an http(s) address.")
        return out
    return os.path.normpath(os.path.join(os.path.dirname(base), ref))


def _read(location: str, cap: int, what: str) -> bytes:
    """GET an http(s) URL, or read a local file; refuse more than `cap` bytes."""
    try:
        if _is_url(location):
            with urllib.request.urlopen(location, timeout=REGISTRY_TIMEOUT_S) as resp:
                # cap + 1 rather than the whole body: Content-Length is the remote
                # server's claim, not a limit, and a broken or hostile server can
                # stream until this process runs out of memory.
                data = resp.read(cap + 1)
        else:
            with open(location, "rb") as fh:
                data = fh.read(cap + 1)
    except urllib.error.HTTPError as exc:
        raise PluginError("registry_http", f"{location} answered {exc.code} {exc.reason}.")
    except (urllib.error.URLError, OSError) as exc:
        reason = getattr(exc, "reason", None) or getattr(exc, "strerror", None) or exc
        raise PluginError("registry_unreachable", f"Could not read {location}: {reason}.")
    if len(data) > cap:
        raise PluginError("too_large", f"{what} at {location} is larger than "
                                       f"{cap // 1024:,} kB.")
    return data


# ===========================================================================
# Install, check, uninstall, re-validate
# ===========================================================================
def start_install(source: dict, mode: str = "own") -> str:
    """Start installing a tool in the background; return the job's id.

    `source` is {id} (a tool in the store) or {bundle_b64, filename} (a
    `.pvtool` someone chose), and `mode` is "own" or "shared". A tool without
    a pixi.toml is installed in mode "app" whatever was asked. `job(id)` reports
    progress, and the outcome once there is one.
    """
    _check_request(source, mode)
    rec = {"id": uuid.uuid4().hex, "status": "running", "stage": "download", "log": []}
    with _JOBS_LOCK:
        _JOBS[rec["id"]] = rec
        finished = [k for k, j in _JOBS.items() if j["status"] != "running"]
        for k in finished[:max(0, len(_JOBS) - MAX_JOBS)]:
            del _JOBS[k]
    threading.Thread(target=_install_job, args=(rec, source, mode), daemon=True).start()
    return rec["id"]


def job(jid: str) -> dict:
    """{id, status: running|done|error, stage, log, manifest?, report?, mode?, error?}.

    `mode` comes with a finished install: where the tool now runs, which is
    "app" for a tool without a pixi.toml whatever was asked.
    """
    with _JOBS_LOCK:
        rec = _JOBS.get(str(jid))
        if rec is None:
            raise PluginError("unknown_job", f"No install job {jid!r}.")
        return dict(rec, log=list(rec["log"]))


def _install_job(rec: dict, source: dict, mode: str) -> None:
    try:
        out = install(source, mode, rec)
        with _JOBS_LOCK:
            rec.update(stage="done", manifest=out["manifest"], report=out["report"],
                       mode=out["mode"], status="done")
    except Exception as exc:                                    # noqa: BLE001
        if isinstance(exc, PluginError):
            error = {"code": exc.code, "message": exc.message}
        else:
            # A bug here, not a fault in the tool; said in those words so
            # nobody goes looking for it in the tool's code.
            error = {"code": "install_failed",
                     "message": f"The install stopped on an error: {type(exc).__name__}: {exc}"}
        with _JOBS_LOCK:
            if getattr(exc, "report", None) is not None:
                rec["report"] = exc.report
            rec.update(error=error, status="error")


def install(source: dict, mode: str = "own", rec: dict = None) -> dict:
    """Install a tool now, in this thread: the whole of one install job.

    Returns {manifest, report, installed_at, mode}. Raises PluginError, with
    the gates' report attached (`.report`) when they refused the tool; then the
    version installed before, if any, is installed again, exactly as it was.
    `rec`, a job record, receives the stage and pixi's log as they happen.
    """
    _check_request(source, mode)

    def log(line):
        _log(rec, line)

    if not _INSTALL_LOCK.acquire(blocking=False):
        log("Waiting for another install to finish.")
        _INSTALL_LOCK.acquire()
    try:
        _stage(rec, "download")
        data, origin, requested = _source_bundle(source, log)
        root = plugins_dir()
        os.makedirs(root, exist_ok=True)
        # Dotted, so never a listed tool, and inside plugins/ so that moving it
        # into place is a rename.
        staging = tempfile.mkdtemp(prefix=".incoming-", dir=root)
        try:
            manifest = _unpack(data, staging, requested)
            pid = manifest["id"]
            incoming = os.path.join(root, f".{pid}.incoming")
            shutil.rmtree(incoming, ignore_errors=True)
            os.rename(staging, incoming)
        finally:
            shutil.rmtree(staging, ignore_errors=True)
        return _swap_in(root, incoming, manifest, origin, mode, rec, log)
    finally:
        _INSTALL_LOCK.release()


def _swap_in(root, incoming, manifest, origin, mode, rec, log) -> dict:
    """Put an unpacked tool in place, build its environment, gate it; undo on failure."""
    pid = manifest["id"]
    dest = os.path.join(root, pid)
    retired = os.path.join(root, f".{pid}.retired")
    previous = _sidecar(dest)["mode"] if os.path.isdir(dest) else None
    shutil.rmtree(retired, ignore_errors=True)
    # Removed with the sidecars' arrival: until then this version has not
    # passed its gates, and a server stopped meanwhile undoes it on its next
    # start (recover_installs).
    _write_json(os.path.join(incoming, _INSTALLING), {"mode": mode, "previous": previous})
    if previous is not None:
        os.rename(dest, retired)
    try:
        os.rename(incoming, dest)
    except OSError:
        # For the one instant between the two renames the id is absent rather
        # than half-written; if the second fails, the previous version goes back.
        shutil.rmtree(incoming, ignore_errors=True)
        if previous is not None:
            os.rename(retired, dest)
        raise
    shared = None                   # the app manifest a shared install changed
    try:
        _stage(rec, "environment")
        if not envs.has_pixi(dest):
            installed = "app"
            log("It has no pixi.toml, so it runs in PointillViz's own environment.")
        elif mode == "shared":
            installed, shared = "shared", app_manifest()
            if shared is None:
                raise PluginError("shared_unavailable", _shared_reason())
            log("Adding its requirements to PointillViz's environment.")
            envs.apply_shared(shared, dest, pid, log)
        else:
            installed = "own"
            log("Building its own environment.")
            envs.install_dedicated(dest, "default", log)
            # Built now rather than by its first GPU run, which would download
            # it without a word: a run's log hides pixi's progress.
            if _gpu_name() and "gpu" in envs.tool_environments(dest):
                log("Building its GPU environment.")
                envs.install_dedicated(dest, "gpu", log)

        _stage(rec, "gates")
        log("Running the gates on the CPU.")
        report = gates.validate(dest, env="own" if installed == "own" else "app",
                                device="cpu", extra_paths=_extra_paths(manifest), log=log)
        if not report.get("ok"):
            exc = PluginError("validation_failed", _why_refused(manifest, report))
            # The gates travel with the refusal: "it failed validation" is not
            # a sentence anyone can act on.
            exc.report = report
            raise exc
        installed_at = _iso(time.time())
        _write_json(os.path.join(dest, ".pv_source.json"),
                    {"source": origin, "installed_at": installed_at, "id": pid,
                     "version": manifest["version"], "mode": installed})
        _write_json(os.path.join(dest, ".pv_report.json"), report)
        os.remove(os.path.join(dest, _INSTALLING))
    except BaseException:
        # The new version goes, with whatever environment it got, and the
        # previous one comes back exactly as it was, its own environment
        # included: a pixi environment is valid again once back at its path.
        shutil.rmtree(dest, ignore_errors=True)
        if os.path.isdir(retired):
            os.rename(retired, dest)
        if shared is not None:
            _unshare(shared, dest, pid, previous, log)
        raise
    shutil.rmtree(retired, ignore_errors=True)
    app = _app_workspace() if previous == "shared" and installed != "shared" else None
    if app is not None:
        # The requirements of the version it replaced leave PointillViz's
        # environment with it. Not fatal: uninstall takes them out too.
        try:
            envs.remove_shared(app, pid, log)
        except PluginError as exc:
            log(f"Could not take the previous version's packages out of PointillViz's "
                f"environment: {exc.message}")
    log(f"Installed {manifest['name']} {manifest['version']}.")
    return {"manifest": manifest, "report": report, "installed_at": installed_at,
            "mode": installed}


def _unshare(app: str, dest: str, pid: str, previous, log) -> None:
    """Undo a shared install that failed: PointillViz's environment goes back
    to the previous version's requirements, or to none of this tool's."""
    try:
        if previous == "shared":
            envs.apply_shared(app, dest, pid, log)
        else:
            envs.remove_shared(app, pid, log)
    except PluginError as exc:
        log(f"Could not restore PointillViz's environment: {exc.message}")


def check_shared_install(source: dict) -> dict:
    """{consistent, changes:[{name, before, after}], error}: what installing this
    tool into PointillViz's environment would change, worked out on a copy.

    Consistent means the tool only ADDS packages. A failed solve, or a package
    PointillViz already has changing or disappearing, is inconsistent.
    """
    app = app_manifest()
    if app is None:
        raise PluginError("shared_unavailable", _shared_reason())
    data, _origin, requested = _source_bundle(source)
    tmp = tempfile.mkdtemp(prefix="pv_check_")
    try:
        manifest = _unpack(data, tmp, requested)
        if not envs.has_pixi(tmp):
            # Nothing to add: it runs in PointillViz's environment as it is.
            return {"consistent": True, "changes": [], "error": None}
        return envs.check_shared(app, tmp, manifest["id"])
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def uninstall(pid: str) -> None:
    """Remove an installed tool, and its own environment with it.

    Its requirements also leave PointillViz's environment when it was
    installed there, or once was and they were left behind. A tool installed
    there takes them out even when this server runs outside that environment
    (pixi edits a workspace it is not running); without pixi or Python 3.11
    it is refused rather than removed with its packages left in. Works on a
    broken tool, which is the point.
    """
    path = _plugin_dir(pid)
    with _INSTALL_LOCK:
        app = app_manifest()
        if app is None and _sidecar(path)["mode"] == "shared":
            app = _app_workspace()
        if app is not None:
            # A no-op when the app's pixi.toml has no feature for this tool.
            envs.remove_shared(app, pid)
        shutil.rmtree(path)


def recover_installs(log=None) -> list:
    """Undo the installs a stopped server left half done; return their ids.

    An install puts the new version in place before it builds its
    environment and runs its gates. A server stopped in between leaves
    `plugins/<id>` holding a version that never passed them, marked
    `.pv_installing`, with the version it replaced in `.<id>.retired`. Called
    once by the server as it starts, before anything is listed or run: the
    marked version goes, the retired one comes back, and for a shared install
    PointillViz's environment goes back to that version's requirements. One
    server per plugins folder, as the install lock already assumes.
    """
    log = log or (lambda line: None)
    root = plugins_dir()
    names = sorted(os.listdir(root)) if os.path.isdir(root) else []
    out = []
    for name in names:
        path = os.path.join(root, name)
        if (name.startswith(".") and name.endswith(".incoming")) or name.startswith(".incoming-"):
            shutil.rmtree(path, ignore_errors=True)         # never put in place
    for pid in sorted({n[1:-len(".retired")] for n in names
                       if n.startswith(".") and n.endswith(".retired")}
                      | {n for n in names if os.path.isfile(os.path.join(root, n, _INSTALLING))}):
        dest, retired = os.path.join(root, pid), os.path.join(root, f".{pid}.retired")
        marker = os.path.join(dest, _INSTALLING)
        if not os.path.isfile(marker) and os.path.isdir(dest):
            shutil.rmtree(retired, ignore_errors=True)      # finished; left to delete
            continue
        try:
            with open(marker, encoding="utf-8") as fh:
                started = json.load(fh)
        except (OSError, ValueError):
            started = {}
        shutil.rmtree(dest, ignore_errors=True)
        if os.path.isdir(retired):
            os.rename(retired, dest)
        app = _app_workspace() if started.get("mode") == "shared" else None
        if app is not None:
            _unshare(app, dest, pid, started.get("previous"), log)
        out.append(pid)
    return out


def validate_plugin(pid: str) -> dict:
    """Re-run the gates against an ALREADY INSTALLED tool, where it runs.

    The same gates and launcher install used, so "why is this tool failing
    now" is answered by the same report that let it in — the dataset, the
    environment and the SDK can all have changed since.
    """
    path = _plugin_dir(pid)
    try:
        manifest = tool_manifest.load(path)
    except (ManifestError, OSError):
        manifest = None             # the manifest gate says what is wrong
    with _INSTALL_LOCK:
        return gates.validate(path, env="own" if _sidecar(path)["mode"] == "own" else "app",
                              device="cpu", extra_paths=_extra_paths(manifest))


def _check_request(source, mode) -> None:
    if mode not in ("own", "shared"):
        raise PluginError("bad_mode", f"mode must be 'own' or 'shared', not {mode!r}.")
    if not isinstance(source, dict) or not (source.get("id") or source.get("bundle_b64")):
        raise PluginError("no_bundle", "Send either the id of a tool in the store, or a "
                                       ".pvtool file as bundle_b64.")


def _source_bundle(source: dict, log=None) -> tuple:
    """(bundle bytes, source record for the sidecar, the id the store was asked for)."""
    if source.get("bundle_b64"):
        try:
            data = base64.b64decode(source["bundle_b64"], validate=True)
        except (ValueError, TypeError) as exc:
            raise PluginError("bad_bundle", f"The upload is not valid base64 ({exc}).")
        return data, {"kind": "upload", "filename": str(source.get("filename") or "")}, None
    pid = _check_id(source.get("id"))
    tool = _registry_tool(pid)
    published = tool.get("bundle") if isinstance(tool.get("bundle"), dict) else {}
    expected = str(published.get("sha256") or "").lower()
    if not expected:
        raise PluginError("bad_registry", f"The registry gives no checksum for {pid}, "
                                          "so its bundle cannot be checked.")
    url = _resolve(published.get("url"))
    if log is not None:
        log(f"Downloading {url}")
    data = _read(url, MAX_DOWNLOAD_BYTES, "The bundle")
    digest = hashlib.sha256(data).hexdigest()
    if digest != expected:
        raise PluginError("bad_sha256",
                          f"The bundle downloaded from {url} is not the one the registry "
                          f"lists (sha256 {digest}, expected {expected}). Nothing was "
                          "installed.")
    return data, {"kind": "store", "registry_url": registry_url(), "id": pid,
                  "url": url}, pid


def _unpack(data: bytes, dest: str, requested=None) -> dict:
    """Extract a bundle into `dest` and return its manifest; refuse a bundle
    that is not the tool that was asked for."""
    try:
        bundle.extract(data, dest)
        manifest = tool_manifest.load(dest)
    except bundle.BundleError as exc:
        raise PluginError("bad_bundle", str(exc))
    except ManifestError as exc:
        raise PluginError("bad_manifest", str(exc))
    if requested is not None and manifest["id"] != requested:
        # Installed under the manifest's id, a mislabelled (or malicious)
        # bundle would silently replace a different tool.
        raise PluginError("id_mismatch",
                          f"The store's bundle for {requested} holds a different tool, "
                          f"{manifest['id']!r}. Nothing was installed.")
    return manifest


def _extra_paths(manifest) -> tuple:
    """The app root, for tools of manifest schema 1 and 2, which import `backend.*`."""
    return (ROOT,) if manifest is not None and manifest["schema"] < 3 else ()


def _why_refused(manifest: dict, report: dict) -> str:
    """The refusal sentence, built from the gates that actually failed."""
    required = [g for g in (report.get("gates") or []) if g.get("required")]
    bad = [g for g in required if str(g.get("status")) not in ("pass", "skip")]
    # Skips are normally the cascade behind a failure that is already named, so
    # listing them too would bury the cause. They are the fallback rather than
    # part of the sentence, for the case where a required gate skips with no
    # failure above it and there would otherwise be nothing to report.
    bad = bad or [g for g in required if str(g.get("status")) == "skip"]
    detail = "; ".join(f"{g.get('id')}: {g.get('message') or 'failed'}" for g in bad)
    return (f"{manifest.get('id', 'the tool')} was not installed because it fails "
            f"a required check — {detail or 'the gates reported no detail'}.")


def _stage(rec, stage: str) -> None:
    if rec is not None:
        with _JOBS_LOCK:
            rec["stage"] = stage


def _log(rec, line: str) -> None:
    if rec is None or not line:
        return
    with _JOBS_LOCK:
        rec["log"].append(line)
        del rec["log"][:-MAX_JOB_LOG_LINES]


def _write_json(path: str, obj) -> None:
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(obj, fh, indent=1, default=str)


# ===========================================================================
# The run driver
# ===========================================================================
def run_plugin(dataset_dir: str, pid: str, params: dict,
               subset=None, section_filter=None, atlas_composition=None,
               sweep=None, device: str = "cpu", run_id: str = None) -> dict:
    """Run one installed tool against one dataset, in a child process.

    Always returns a dict: `{status:"ok", result, logs, seconds, tool_seconds}`
    or `{status:"error", code, message, ...}`. Only "there is no such tool", a
    manifest that will not parse and a device that does not exist raise,
    because those are questions about the request rather than outcomes of a run.

    `device` is "cpu" or "gpu". The tool runs in the environment it was
    installed with: its own (its `gpu` environment for a GPU run, when it
    declares one), or PointillViz's. `run_id`, when given, is the name
    `cancel` stops the run by. There is no time limit.

    `atlas_composition`, when given, is the composition the tool reads, which
    `subset` and `section_filter` are positions in: every row of the sections
    the viewer shows, for a run from the tool panel (full_detail_scope), or of
    the sections the Assistant's turn reads (`agent_tools._turn_scope`). It is
    passed through to the child's `Dataset` unchanged, never substituted or
    defaulted here; without it the tool reads every section.

    `sweep`, when given ({param, from?, to?, steps?}), runs the tool at every
    value `sweep_values` spaces over that range, in ONE child process, and the
    result is {"sweep": {param, values, steps}}.
    """
    plugin_dir = _plugin_dir(pid)
    try:
        manifest = tool_manifest.load(plugin_dir)
    except ManifestError as exc:
        raise PluginError("bad_manifest", f"{pid} cannot run: {exc}")
    if device not in DEVICES:
        raise PluginError("bad_device", f"device must be 'cpu' or 'gpu', not {device!r}.")

    meta = _dataset_meta(dataset_dir)
    reason = tool_manifest.check_requires(manifest, meta)
    if reason:
        # Refused here rather than inside the tool. `requires` is the tool's
        # own statement of what it cannot handle; spending a process launch to
        # rediscover it produces a worse sentence and a traceback.
        return _fail("unavailable", f"{manifest['name']} {reason}")
    try:
        params = tool_manifest.coerce_params(manifest, params or {})
    except ManifestError as exc:
        return _fail("bad_params", str(exc))
    sweep_req = None
    if sweep is not None:
        if not isinstance(sweep, dict) or sweep.get("param") != manifest.get("sweep"):
            return _fail("bad_sweep", f"{manifest['name']} cannot be swept over "
                                      f"{(sweep or {}).get('param')!r}"
                                      + (f"; its sweep parameter is {manifest['sweep']!r}."
                                         if manifest.get("sweep") else "; it declares none."))
        try:
            _spec, values = tool_manifest.sweep_values(
                manifest, sweep.get("from"), sweep.get("to"), sweep.get("steps"))
        except ManifestError as exc:
            return _fail("bad_sweep", str(exc))
        sweep_req = {"param": manifest["sweep"], "values": values}

    try:
        launcher = envs.launcher(plugin_dir, "own" if _sidecar(plugin_dir)["mode"] == "own"
                                 else "app", DEVICES[device])
    except PluginError as exc:
        return _fail(exc.code, exc.message)
    return launch.run(launcher, plugin_dir, manifest, dataset_dir, params,
                      subset=subset, section_filter=section_filter,
                      atlas_composition=atlas_composition, sweep=sweep_req,
                      device=DEVICES[device], run_id=run_id,
                      extra_paths=_extra_paths(manifest))


#: Corners one selection outline may have. A lasso drawn by hand has a few
#: thousand at most.
MAX_OUTLINE_POINTS = 100_000


def full_detail_scope(dataset_dir: str, composition, subset=None, geometry=None) -> dict:
    """What a run from the tool panel reads on an atlas: every cell of the
    sections the browser shows, whatever level of detail it draws them at.

    `composition` is the browser's (its sections, in its order, `count` rows
    drawn of each, its layout offsets). `subset` is the user's selection as
    positions in it, and `geometry` the selection's outline in viewer
    coordinates ({"kind": "polygon", "points": [[x, y], ...]}), when it has one.

    Returns {"composition": the same sections with every row of each,
    "subset": the selection as positions there (None without one), "added":
    how many cells the outline added}. Each selected cell keeps its row in its
    section (backend.atlas.loaded_to_full_indices); the rows the browser did
    not draw that fall inside the outline join it, by the viewer's own
    even-odd rule on its float32 coordinates, so the subset is the whole
    region. A selection without an outline (a slab, a 3D volume) stays the cells
    the browser drew. A dataset that is not an atlas has no composition to
    read through: {"composition": None} and the subset as given. ValueError
    for a section the atlas lacks, a subset outside the composition, or a
    malformed outline.
    """
    meta = _dataset_meta(dataset_dir)
    if not meta.get("atlas") or not composition:
        return {"composition": None, "subset": subset, "added": 0}
    import numpy as np
    from backend.atlas import full_detail_composition, loaded_to_full_indices
    full = full_detail_composition(meta, composition)
    if subset is None:
        return {"composition": full, "subset": None, "added": 0}
    if not isinstance(subset, list) or any(isinstance(i, bool) or not isinstance(i, int)
                                           for i in subset):
        raise ValueError("subset must be an array of integer cell indices.")
    idx = loaded_to_full_indices(subset, composition, full)
    added = 0
    points = _outline_points(geometry)
    if points is not None:
        extra = _undrawn_inside(dataset_dir, meta, composition, full, points)
        added = int(extra.size)
        if added:
            idx = np.union1d(idx, extra)
    return {"composition": full, "subset": [int(i) for i in idx], "added": added}


def _outline_points(geometry):
    """The outline's corners as an (n, 2) float64 array, None without one."""
    if geometry is None:
        return None
    import numpy as np
    if not isinstance(geometry, dict) or geometry.get("kind") != "polygon":
        raise ValueError("selection_geometry must be {kind: \"polygon\", points: [[x, y], ...]}.")
    points = geometry.get("points")
    if not isinstance(points, list) or not 3 <= len(points) <= MAX_OUTLINE_POINTS:
        raise ValueError(f"selection_geometry needs 3 to {MAX_OUTLINE_POINTS:,} points.")
    for p in points:
        if not (isinstance(p, list) and len(p) == 2
                and all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in p)):
            raise ValueError("selection_geometry points must be [x, y] pairs of numbers.")
    arr = np.asarray(points, dtype=np.float64)
    if not np.isfinite(arr).all():
        raise ValueError("selection_geometry points must be finite.")
    return arr


def _undrawn_inside(dataset_dir: str, meta: dict, drawn, full, points):
    """Positions in `full` of the rows `drawn` leaves out (each section's rows
    past the browser's count) that lie inside the outline `points`.

    Coordinates are formed as the viewer forms them (frontend/js/atlas.js
    fillFields): the shard's float32 x plus the layout offset, rounded back
    to float32; the test is the viewer's pointInPolygon (frontend/js/util.js).
    """
    import numpy as np
    from backend.atlas import _NP_DTYPE, _safe_name
    layout = [c for c in meta["record_layout"] if c["dtype"] in _NP_DTYPE]
    disk = [c for c in layout if c.get("offset", 0) >= 0 and c["name"] != "section_idx"]
    rec = np.dtype([(c["name"], _NP_DTYPE[c["dtype"]]) for c in disk])
    x0, y0 = points.min(axis=0)
    x1, y1 = points.max(axis=0)
    found = []
    start = 0
    for d, f in zip(drawn, full):
        lo, hi = int(d.get("count") or 0), int(f["count"])
        if hi > lo:
            path = os.path.join(dataset_dir, "sections", _safe_name(f["section_id"]), "cells.bin")
            on_disk = os.path.getsize(path) // rec.itemsize
            rows = np.memmap(path, dtype=rec, mode="r", shape=(on_disk,))[lo:min(hi, on_disk)]
            x = (rows["x"].astype(np.float64) + float(f.get("offset_x") or 0.0)) \
                .astype(np.float32).astype(np.float64)
            y = (rows["y"].astype(np.float64) + float(f.get("offset_y") or 0.0)) \
                .astype(np.float32).astype(np.float64)
            near = np.flatnonzero((x >= x0) & (x <= x1) & (y >= y0) & (y <= y1))
            if near.size:
                found.append(start + lo + near[_in_polygon(x[near], y[near], points)])
        start += hi
    return np.concatenate(found) if found else np.zeros(0, dtype=np.int64)


def _in_polygon(px, py, points):
    """The viewer's even-odd rule, frontend/js/util.js pointInPolygon, to the
    bit: an edge from corner j to corner i counts for a point when
    (yi > py) != (yj > py) and px < (xj - xi) * (py - yi) / (yj - yi + 1e-12) + xi.
    Points are sorted by y once, so each edge visits only those in its y span.
    """
    import numpy as np
    order = np.argsort(py, kind="stable")
    ys, xs = py[order], px[order]
    hit = np.zeros(ys.size, dtype=bool)
    n = points.shape[0]
    j = n - 1
    for i in range(n):
        xi, yi = float(points[i, 0]), float(points[i, 1])
        xj, yj = float(points[j, 0]), float(points[j, 1])
        # (yi > py) != (yj > py) holds exactly for py in [min, max).
        a = np.searchsorted(ys, min(yi, yj), side="left")
        b = np.searchsorted(ys, max(yi, yj), side="left")
        if b > a:
            xint = (xj - xi) * (ys[a:b] - yi) / (yj - yi + 1e-12) + xi
            hit[a:b] ^= xs[a:b] < xint
        j = i
    inside = np.zeros(ys.size, dtype=bool)
    inside[order] = hit
    return inside


def cancel(run_id: str) -> bool:
    """Stop the run started under `run_id`, and everything it started. True if one was running."""
    return launch.cancel(str(run_id))


def _dataset_meta(dataset_dir: str) -> dict:
    # meta.json, read the way the app reads it: the same file the tool's
    # Dataset opens, so the `requires` check and the tool see one dataset.
    from backend.diffexp import _load_meta
    try:
        return _load_meta(dataset_dir)
    except (OSError, ValueError) as exc:
        raise PluginError("no_dataset",
                          f"{os.path.basename(dataset_dir)} has no readable "
                          f"meta.json ({exc}).")


def _fail(code: str, message: str, **extra) -> dict:
    out = {"status": "error", "code": code, "message": message}
    out.update({k: v for k, v in extra.items() if v not in (None, "", [])})
    return out
