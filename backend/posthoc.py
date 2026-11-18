"""
Add a layer to a dataset that is already converted: an image file
(backend/imagefiles.py) or a transcripts table (backend/transcripts.py). This is
the app's door to the two builders; their CLI `attach` commands stay as they are.
Cell boundaries take the same road through backend/boundaryattach.py.

What the app needs that the CLI attach functions do not give:

  * Nothing is replaced by accident. A post-hoc image always gets a NEW group
    id: the slug of its name (or of the file), then _2, _3 ... until it is
    neither an image's id nor a layer's name, so tiling it can never touch
    another image's tiles. A dataset keeps one transcripts table, so a second
    one replaces the first (the UI says "Replace"), and the first stays whole
    until the commit.
  * A failure changes nothing. Each build writes into a staging folder inside
    the dataset, <dataset>/.posthoc-<host>-<pid>-<token>/, on the same
    filesystem, so the commit is a rename. The dataset itself is touched only at
    the commit, under `commit_lock`: the product is renamed into place, meta.json
    is re-read and rewritten atomically, the manifest entry is patched. A step
    that fails undoes the ones before it, so meta.json, the manifest and every
    file that was there stay byte-identical, and the staging folder goes. If an
    undo step fails too, the undoing stops there (each step assumes the later
    ones were undone) and the staging folder is kept: the next attach's sweep
    puts back what meta.json references and deletes the rest.
  * The refusals are in the words the UI uses (refusal()), and are checked
    before any work.

Scale and offset are in the dataset's own world coordinates, which is what the
viewer shows. With meta.spatial.pixel_size_um set, cells.bin already holds the
file's coordinates times that size, so nothing is multiplied again here.
"""

from __future__ import annotations

import contextlib
import json
import math
import os
import re
import shutil
import signal
import socket
import sys
import time
import traceback
import uuid

LAYERS = ("image", "transcripts", "boundaries")
# What an attach leaves in the dataset while it runs: its staging folder, and the
# transcripts table it replaces, moved aside (never into the staging folder, so a
# failure that keeps the staging folder can never take the only copy with it).
# Both are named <prefix><host>-<pid>-<token>: the next attach sweeps one only
# when its process, on this computer, is gone, or when it is a day old.
_STAGING = ".posthoc-"
_OLD_TX = ".transcripts-old-"
# Whoever left it, after this long: a run on another computer that shares the
# datasets folder cannot be checked for being alive.
_LEFTOVER_MAX_AGE_S = 24 * 3600.0
_HOST = re.sub(r"[^A-Za-z0-9.-]", "_", socket.gethostname()) or "host"
# The build's share of the job's bar; the commit takes the rest.
_BUILD_LO, _BUILD_HI = 1, 95


class AttachError(Exception):
    """Why a layer could not be added, in one plain sentence shown to the user."""


def refusal(meta):
    """The sentence that refuses every layer for this dataset, or None."""
    meta = meta or {}
    if meta.get("atlas"):
        return ("This dataset is an atlas: each section has its own coordinate frame, "
                "and a layer has one. Add layers to a single-section dataset.")
    mode = (meta.get("spatial") or {}).get("mode")
    if mode != "2d":
        return ("PointillViz shows images, cell boundaries and transcripts only in the 2D "
                f"spatial viewer, and this dataset is {'3D' if mode == '3d' else 'not spatial'}.")
    n = len(meta.get("sections") or [])
    if len(meta.get("section_levels") or []) > 1 and n > 1:
        return (f"This dataset lays out {n} sections side by side, while a layer has one "
                "coordinate frame. Import one section at a time to add layers.")
    return None


# ---- what a dataset has ----------------------------------------------------

def _layer_kind(layer):
    if layer.get("kind") in ("brightfield", "fluorescence"):
        return layer["kind"]
    try:
        channels = int(layer.get("channels") or 3)
    except (TypeError, ValueError):
        channels = 3
    return "brightfield" if channels >= 3 else "fluorescence"


def image_groups(images):
    """The images the viewer shows, grouped as imagetiles.js _initGroups groups
    them: meta.images.groups first, then each loose RGB layer as an image of its
    own and loose single-channel layers of one size as the channels of one image.
    A dataset whose images came from its .h5ad has no groups in meta at all.
    Returns [{"id", "label", "kind", "layers"}] in the viewer's drawing order."""
    im = images or {}
    layers = [l for l in im.get("layers") or [] if isinstance(l, dict) and l.get("name")]
    order = {l["name"]: i for i, l in enumerate(layers)}
    by_name = {l["name"]: l for l in layers}
    taken, groups = set(), []
    for g in im.get("groups") or []:
        if not isinstance(g, dict) or g.get("id") is None:
            continue
        members = [n for n in g.get("layers") or [] if n in by_name and n not in taken]
        if not members:
            continue
        taken.update(members)
        kind = g.get("kind") if g.get("kind") in ("brightfield", "fluorescence") \
            else _layer_kind(by_name[members[0]])
        groups.append({"id": str(g["id"]), "label": g.get("label") or str(g["id"]),
                       "kind": kind, "layers": members})
    loose = {}
    for l in layers:
        if l["name"] in taken:
            continue
        if _layer_kind(l) == "brightfield":
            groups.append({"id": l["name"], "label": l.get("label") or l["name"],
                           "kind": "brightfield", "layers": [l["name"]]})
            continue
        key = ("g:" + str(l["group"])) if l.get("group") is not None \
            else f"{l.get('width')}x{l.get('height')}"
        loose.setdefault(key, []).append(l)
    used = {g["id"] for g in groups}
    for key, members in loose.items():
        if len(members) == 1:
            gid, label = members[0]["name"], members[0].get("label") or members[0]["name"]
        elif key.startswith("g:"):
            gid = label = key[2:]
        else:
            gid, label = "channels", "Channels"
        k = 2
        while gid in used:
            gid = f"{re.sub(r'_[0-9]+$', '', gid)}_{k}"
            k += 1
        used.add(gid)
        groups.append({"id": gid, "label": label, "kind": "fluorescence",
                       "layers": [m["name"] for m in members]})
    groups.sort(key=lambda g: (g["kind"] != "brightfield", order[g["layers"][0]]))
    return groups


def boundary_kind(kind):
    """A boundaries kind as convert.py stores it (polygon_files' rule)."""
    return re.sub(r"[^a-z0-9_-]+", "_", str(kind or "").strip().lower()).strip("_")


def describe(meta, name):
    """GET /api/datasets/<name>/layers without `busy`, which is the server's to say."""
    spatial = meta.get("spatial") or {}
    ranges = spatial.get("ranges") or {}
    tx = meta.get("transcripts")
    return {
        "name": name,
        "title": meta.get("title") or name,
        "atlas": bool(meta.get("atlas")),
        "spatial_mode": spatial.get("mode"),
        "units": spatial.get("units"),
        "pixel_size_um": spatial.get("pixel_size_um"),
        "cell_extent": ({"x": ranges["x"], "y": ranges["y"]}
                        if ranges.get("x") and ranges.get("y") else None),
        "refusal": refusal(meta),
        "images": [{"id": g["id"], "label": g["label"]} for g in image_groups(meta.get("images"))],
        "polygon_kinds": [k["name"] for k in (meta.get("polygons") or {}).get("kinds") or []
                          if isinstance(k, dict) and k.get("name")],
        "transcripts": {"n_total": tx.get("n_total")} if isinstance(tx, dict) else None,
    }


def summary(layer, block, kind=None):
    """One line for a finished job: what was added."""
    if layer == "image":
        group = (block.get("groups") or [{}])[-1]             # merge_images appends
        mine = set(group.get("layers") or [])
        layers = [l for l in block.get("layers") or [] if l.get("name") in mine]
        n_ch = sum(int(l.get("channels") or 1) for l in layers)
        n_tiles = sum(int(L.get("n_tiles") or 0) for l in layers for L in l.get("levels") or [])
        return f"1 image, {n_ch} channel{'s' if n_ch != 1 else ''}, {n_tiles:,} tiles"
    if layer == "transcripts":
        return f"{int(block['n_total']):,} transcripts, {len(block.get('genes') or []):,} genes"
    want = boundary_kind(kind)
    entry = next((k for k in (block or {}).get("kinds") or []
                  if isinstance(k, dict) and boundary_kind(k.get("name")) == want), None)
    if entry and entry.get("n_polys") is not None:
        n = int(entry["n_polys"]) - int(entry.get("n_empty") or 0)
        return f"{entry.get('label') or want}: outlines for {n:,} cells"
    return f"{want} boundaries"


# ---- checks that need no build ---------------------------------------------

def check_scale(value):
    """None, or `value` as a positive finite float."""
    if value is None:
        return None
    try:
        if isinstance(value, bool):
            raise ValueError
        s = float(value)
    except (TypeError, ValueError):
        s = math.nan
    if not (math.isfinite(s) and s > 0):
        raise AttachError("Scale must be a positive number.")
    return s


def check_offset(value):
    """None, or `value` as [x, y], two finite floats."""
    if value is None:
        return None
    try:
        if isinstance(value, (str, bytes, dict)) or len(value) != 2 \
                or any(isinstance(v, bool) for v in value):
            raise ValueError
        x, y = float(value[0]), float(value[1])
        if not (math.isfinite(x) and math.isfinite(y)):
            raise ValueError
    except (TypeError, ValueError):
        raise AttachError("Offset must be two numbers, x and y.") from None
    return [x, y]


def _text(value, what):
    if value is None:
        return None
    if not isinstance(value, str):
        raise AttachError(f"{what} must be text.")
    return value.strip() or None


def _channel_list(value, what):
    """Channel names or indices, as a list or one comma-separated string."""
    if value is None:
        return None
    if isinstance(value, str):
        value = value.split(",")
    if not isinstance(value, (list, tuple)) or any(
            v is None or isinstance(v, (bool, list, dict)) for v in value):
        raise AttachError(f"{what} must be a list of channel names or numbers.")
    return [str(v).strip() for v in value if str(v).strip()] or None


def _index(value, what):
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise AttachError(f"{what} must be a whole number, 0 or more.")
    return value


def check_columns(path, columns):
    """The transcripts column mapping, checked against the table's header now: past
    this point a bad mapping would only be a failed job. Returned as given, so an
    absent qv / cell_id still means "detect it" and a null one "none"."""
    if columns is not None and not isinstance(columns, dict):
        raise AttachError("Columns must name the table's x, y and gene columns.")
    from backend import transcripts as T
    try:
        T._resolve_columns(T._schema_names(path, T.table_format(path)), columns)
    except T.TranscriptsError as exc:
        raise AttachError(sentence(exc)) from exc
    except ImportError:
        raise AttachError("Reading a transcripts table needs pyarrow, which is not installed.") from None
    except Exception as exc:
        raise AttachError(f"{os.path.basename(path)} could not be read as a table "
                          f"({type(exc).__name__}: {exc}).") from exc
    return columns


def request_args(layer, meta, path, body):
    """Keyword arguments for the attach call of one POST /attach body, after every
    check that needs no build. AttachError says what is wrong."""
    if layer == "transcripts":
        return {"columns": check_columns(path, body.get("columns")),
                "scale": check_scale(body.get("scale"))}
    args = {"scale": check_scale(body.get("scale")), "offset": check_offset(body.get("offset"))}
    if layer == "image":
        kind = body.get("kind")
        if kind not in (None, "fluorescence", "brightfield"):
            raise AttachError("Kind must be fluorescence or brightfield.")
        args.update(name=_text(body.get("name"), "The name"),
                    channels=_channel_list(body.get("channels"), "Channels"),
                    exclude=_channel_list(body.get("exclude"), "Exclude"),
                    kind=kind, series=_index(body.get("series"), "Series"),
                    z=_index(body.get("z"), "The plane"))
        return args
    # boundaryattach.attach checks the kind again, in these same words.
    kind = _text(body.get("kind"), "The kind")
    norm = boundary_kind(kind)
    if not norm:
        raise AttachError("Give these boundaries a kind, such as cell or nucleus, in letters, "
                          "digits, - or _.")
    have = {boundary_kind(k.get("name")) for k in (meta.get("polygons") or {}).get("kinds") or []
            if isinstance(k, dict)}
    if norm in have:
        raise AttachError(f"This dataset already has {norm} boundaries. Give these another kind.")
    args.update(kind=kind, label_image=_text(body.get("label_image"), "The label image"),
                shapes=_text(body.get("shapes"), "The shapes"),
                h5ad_kind=_text(body.get("h5ad_kind"), "The h5ad kind"),
                link=_text(body.get("link"), "The link"))
    return args


# ---- attach ------------------------------------------------------------------

def attach_image(dataset_dir, path, *, name=None, channels=None, exclude=None, kind=None,
                 scale=None, offset=None, series=None, z=None, progress=None,
                 commit_lock=None):
    """Tile an image file into the dataset as a new image. Returns the new
    meta["images"]. `name` is what the viewer calls it (the id is its slug)."""
    from backend import imagefiles as IF
    dataset_dir = os.path.abspath(dataset_dir)
    report = _Progress(progress)
    meta = _read_meta(dataset_dir)
    _refuse(meta)
    scale, offset = check_scale(scale), check_offset(offset)
    name = (name or "").strip() or None
    path = os.path.abspath(str(path))
    if not os.path.exists(path):
        raise AttachError(f"No such file or folder: {path}.")
    existing = meta.get("images") or None
    # One tile size and codec per dataset: the client reads them once, for every layer.
    tile_size = int((existing or {}).get("tile_size") or IF.TILE_SIZE)
    codec = (existing or {}).get("codec") or "jpeg"
    try:
        info = IF.probe(path, series=series, z=z)
        transform = _shifted(IF.resolve_transform(meta, info, scale, offset, None), meta)
    except IF.ImageFileError as exc:
        raise AttachError(sentence(exc)) from exc
    except Exception as exc:
        raise AttachError(f"{os.path.basename(path.rstrip('/'))} could not be read as an "
                          f"image ({type(exc).__name__}: {exc}).") from exc
    staging = _new_staging(dataset_dir)       # sweeps first: a layer it puts back is taken
    undo = _Undo()
    try:
        taken = _image_names(dataset_dir, existing)
        gid = _free_id(IF._slug(name, "") or IF._default_group(info), taken)
        try:
            group, layers = IF.build_layers(
                path, staging, group=gid, label=name or IF._default_label(info),
                channels=channels, exclude=exclude, kind=kind, series=series, z=z,
                tile_size=tile_size, codec=codec, transform=transform, taken=taken,
                progress=report)
        except IF.ImageFileError as exc:
            raise AttachError(sentence(exc)) from exc
        report.step(96, f"Adding {group['label']} to the dataset")
        with _held(commit_lock):
            return _commit_image(dataset_dir, staging, group, layers, tile_size, codec,
                                 report, undo)
    finally:
        _discard(staging, undo)


def _layout_shift_of(meta):
    """The (dx, dy) convert() added to these cells (convert._layout_shift): (0, 0)
    unless the dataset has several section levels, and refusal() has turned away
    every such layout with more than one section."""
    from backend.convert import _layout_shift
    sections = meta.get("sections") or []
    return _layout_shift(sections, "2d", len(meta.get("section_levels") or []),
                         section_id=sections[0].get("section_id") if sections else None)


def _shifted(transform, meta):
    """An image file's px -> world affine, moved by the layout shift of the cells.
    Scale and Offset place the image against the cells' own (file) coordinates,
    as in the import step and as transcripts and boundaries are placed; the viewer
    applies a transformed image's affine as it is, with no world_offset."""
    dx, dy = _layout_shift_of(meta)
    if dx == 0.0 and dy == 0.0:
        return transform
    (a, b, c), (d, e, f) = transform if transform is not None else ((1.0, 0.0, 0.0), (0.0, 1.0, 0.0))
    return [[a, b, c + dx], [d, e, f + dy]]


def attach_transcripts(dataset_dir, path, *, columns=None, scale=1.0, progress=None,
                       commit_lock=None):
    """Build a transcripts table into the dataset, replacing the one it has.
    Returns the new meta["transcripts"]."""
    from backend import transcripts as T
    dataset_dir = os.path.abspath(dataset_dir)
    report = _Progress(progress)
    meta = _read_meta(dataset_dir)
    _refuse(meta)
    scale = check_scale(scale) or 1.0
    path = os.path.abspath(str(path))
    # A folder of Parquet parts is one table: how a SpatialData store keeps points.
    if not (os.path.isfile(path) or (path.lower().endswith(".parquet") and os.path.isdir(path))):
        raise AttachError(f"No such table: {path}.")
    columns = check_columns(path, columns)
    # (0, 0) for one section, as transcripts.attach computes it; refusal() has
    # already turned away the grids a single world_offset cannot describe.
    shift = _layout_shift_of(meta)
    ranges = (meta.get("spatial") or {}).get("ranges") or {}
    cfg = {"format": T.table_format(path), "columns": dict(columns or {}), "scale": scale}
    staging = _new_staging(dataset_dir)
    undo = _Undo()
    try:
        built = T.build_transcripts(path, staging, cfg, world_offset=shift,
                                    cell_extent={"x": ranges.get("x"), "y": ranges.get("y")},
                                    progress=report)
        if not built:
            # The builder never raises; its last WARN line is the reason.
            why = re.sub(r"^transcripts builder failed: TranscriptsError: ", "",
                         report.last_warn or "the transcripts table could not be read")
            raise AttachError(sentence(why))
        report.step(96, "Adding the transcripts to the dataset")
        with _held(commit_lock):
            replaced = _commit_transcripts(dataset_dir, staging, built, report, undo)
        if replaced:
            report.step(98, "Removing the previous transcripts")
            shutil.rmtree(replaced, ignore_errors=True)
        return built
    finally:
        _discard(staging, undo)


# ---- an attach job's own process --------------------------------------------

def child_main(conn, layer, dataset_dir, path, args):
    """The process serve.py spawns for one attach job. Runs the attach and tells the
    server over `conn` (a multiprocessing Connection) its progress, ("progress",
    pct, msg); when it needs the commit lock, ("lock",) and ("unlock",); and how it
    ended, ("done", summary) or ("error", sentence).

    Why a process of its own: tiling an image (imagefiles) and building polygon
    tiles (polygonpack) fork a pool of workers, and a fork copies every lock the
    other threads hold at that instant. In the threaded server those are the
    request threads logging each poll of the job, pyarrow's jemalloc and pool
    threads after a transcripts build... and a worker that inherits one held
    blocks forever, and with it the pool's join(). A spawned process forks from
    a single thread. The build's memory leaves with it too: a large transcripts
    table can peak at several GB, and a server that built it in its own process
    would keep much of that afterwards.

    It makes a process group of its own first, so that a cancel, the server's
    watchdog or its closing kills it together with the pool it forks
    (serve._kill_attach_process). Before that it starts a resource tracker of its
    own, which stays outside the group: a killed image build leaves its pyramid in
    /dev/shm, and only the tracker unlinks it, once every process holding the
    tracker's pipe is gone. The spawn hands down the server's tracker (spawn_main
    sets _resource_tracker._fd), which the server holds open for its whole run, so
    with that tracker a cancelled build's segments would stay until the server
    exited."""
    from multiprocessing import resource_tracker
    tracker = resource_tracker._resource_tracker
    if tracker._fd is not None:
        os.close(tracker._fd)
        tracker._fd = None
    tracker.ensure_running()
    os.setpgrp()
    # Out of the terminal's foreground group, a write to a terminal set to
    # `tostop` would stop the process (SIGTTOU); ignored, the write goes through.
    signal.signal(signal.SIGTTOU, signal.SIG_IGN)

    def progress(pct, msg):
        conn.send(("progress", pct, msg))
    lock = _ServerLock(conn)
    try:
        if layer == "image":
            block = attach_image(dataset_dir, path, progress=progress, commit_lock=lock, **args)
        elif layer == "transcripts":
            block = attach_transcripts(dataset_dir, path, progress=progress, commit_lock=lock, **args)
        else:
            from backend import boundaryattach
            try:
                block = boundaryattach.attach(dataset_dir, path, progress=progress,
                                              commit_lock=lock, **args)
            except boundaryattach.BoundaryAttachError as exc:
                raise AttachError(str(exc)) from exc
        outcome = ("done", summary(layer, block, kind=args.get("kind")))
    except AttachError as exc:
        outcome = ("error", str(exc))
    except Exception as exc:
        traceback.print_exc()
        outcome = ("error", f"Adding the {layer} failed ({type(exc).__name__}: {exc}).")
    # A server that has gone away is told nothing; the dataset is as it was, or
    # committed whole if it went away during the commit.
    with contextlib.suppress(OSError):
        conn.send(outcome)
    conn.close()


class _ServerLock:
    """commit_lock in an attach job's process. The server holds its real lock
    (serve._commit_lock) from "lock" to "unlock", in its own process, where every
    other writer of meta.json and the manifest takes it. A server that has gone
    away grants nothing: the request raises and nothing is committed."""

    def __init__(self, conn):
        self.conn = conn

    def __enter__(self):
        self.conn.send(("lock",))
        if self.conn.recv() != "locked":
            raise RuntimeError("the server did not grant the commit lock")
        return self

    def __exit__(self, *exc):
        with contextlib.suppress(OSError):
            self.conn.send(("unlock",))
        return False


# ---- the commits -----------------------------------------------------------

def _commit_image(dataset_dir, staging, group, layers, tile_size, codec, report, undo):
    from backend import imagefiles as IF
    from backend.convert import _json_finite
    from backend.transcripts import _with_key_after
    meta_path = os.path.join(dataset_dir, "meta.json")
    old = _read_bytes(meta_path)
    meta = _parse_meta(old, dataset_dir)          # re-read: it may have changed
    _refuse(meta)
    cur = meta.get("images") or None
    names = [l["name"] for l in layers]
    # The server lets one attach run per dataset; a CLI run is what could get here.
    if int((cur or {}).get("tile_size") or tile_size) != tile_size \
            or ({group["id"], *names} & _image_names(dataset_dir, cur)):
        raise AttachError("The dataset's images changed while this one was being tiled, "
                          "so nothing was added. Add it again.")
    im, _ = IF.merge_images(cur, group, layers, tile_size=tile_size, codec=codec)
    images_dir = os.path.join(dataset_dir, "images")
    with undo:
        if not os.path.isdir(images_dir):
            os.mkdir(images_dir)
            undo.add(os.rmdir, images_dir)
        for n in names:
            src, dst = os.path.join(staging, "images", n), os.path.join(images_dir, n)
            os.rename(src, dst)
            undo.add(os.rename, dst, src)
        _write_json(meta_path, _json_finite(_with_key_after(
            meta, "images", im, ("boundaries", "embeddings", "obsm_matrices"))))
        undo.add(_write_bytes, meta_path, old)
        _patch_manifest(dataset_dir, meta, [("has_images", True, ("has_boundaries",))], report)
    return im


def _commit_transcripts(dataset_dir, staging, built, report, undo):
    """Swap the staged product in for <dataset>/transcripts (a fixed folder: the
    frontend asks for /transcripts/...). Returns where the table it replaced now
    is, for the caller to delete, or None. That folder sits in the dataset beside
    the staging folder, not in it: whatever fails, it is never removed with it."""
    from backend.convert import _json_finite
    from backend.transcripts import _with_key_after
    meta_path = os.path.join(dataset_dir, "meta.json")
    old = _read_bytes(meta_path)
    meta = _parse_meta(old, dataset_dir)          # re-read: it may have changed
    _refuse(meta)
    final = os.path.join(dataset_dir, "transcripts")
    new = os.path.join(staging, "transcripts")
    aside = os.path.join(dataset_dir, _OLD_TX + _tag()) if os.path.lexists(final) else None
    with undo:
        if aside:
            os.rename(final, aside)
            undo.add(os.rename, aside, final)
            # A rename keeps the table's own mtime; the age rule of _abandoned (for
            # another computer's leftovers) must count from now.
            with contextlib.suppress(OSError):
                os.utime(aside)
        os.rename(new, final)
        undo.add(os.rename, final, new)
        _write_json(meta_path, _json_finite(_with_key_after(
            meta, "transcripts", built, ("polygons", "images", "boundaries", "embeddings"))))
        undo.add(_write_bytes, meta_path, old)
        _patch_manifest(dataset_dir, meta, [
            ("has_transcripts", True, ("has_polygons", "has_images", "has_boundaries")),
            ("n_transcripts", built["n_total"], ("has_transcripts",))], report)
    return aside


def _patch_manifest(dataset_dir, meta, updates, report):
    """Set `updates`, [(key, value, anchors)], on the dataset's manifest entry. A
    dataset the manifest does not list is a WARN (the server adopts it from its
    meta.json at the next listing); a manifest that cannot be read stops the commit."""
    from backend.transcripts import _with_key_after
    path = os.path.join(os.path.dirname(dataset_dir), "manifest.json")
    try:
        man = json.loads(_read_bytes(path))
    except FileNotFoundError:
        report.warn(f"no manifest at {path}; it was not updated")
        return
    except ValueError:
        raise AttachError("datasets/manifest.json could not be read, so nothing was added.") from None
    # By folder name only: a folder copied by hand keeps its original's meta.name,
    # and must not patch the original's entry.
    name = os.path.basename(dataset_dir)
    entries = man.get("datasets") or []
    hit = next((i for i, e in enumerate(entries) if e.get("name") == name), None)
    if hit is None:
        report.warn(f"{name!r} is not in {path}; it was not updated")
        return
    entry = entries[hit]
    for key, value, anchors in updates:
        entry = _with_key_after(entry, key, value, anchors)
    entries[hit] = entry
    _write_json(path, man)


# ---- small helpers -----------------------------------------------------------

class _Progress:
    """A build's progress(pct, msg), folded into the job's bar (the build gets
    _BUILD_LO.._BUILD_HI, the commit the rest). Keeps the last WARN line, which
    is how build_transcripts says why it returned None."""

    def __init__(self, cb):
        self.cb = cb
        self.last_warn = None

    def __call__(self, pct, msg):
        text = str(msg)
        if "WARN:" in text:
            self.last_warn = text.split("WARN:", 1)[1].strip()
        if pct is not None:
            pct = _BUILD_LO + (_BUILD_HI - _BUILD_LO) * min(max(float(pct), 0.0), 100.0) / 100.0
        self._send(pct, text)

    def step(self, pct, msg):
        self._send(pct, msg)

    def warn(self, msg):
        self._send(None, f"  WARN: {msg}")

    def _send(self, pct, msg):
        if self.cb is None:
            return
        try:
            self.cb(None if pct is None else int(pct), str(msg))
        except Exception:
            pass                       # a progress callback never takes a build down


class _Undo:
    """Steps to take back, newest first, when the block they were done in raises;
    the original error is what propagates. A step that cannot be taken back stops
    the undoing there, since each step assumes the later ones were taken back
    (meta.json still naming the new layers means they stay where it says), and
    `failed` tells the caller to keep its staging folder for the sweep."""

    def __init__(self):
        self.steps = []
        self.failed = False

    def add(self, fn, *args):
        self.steps.append((fn, args))

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        if exc_type is not None:
            for fn, args in reversed(self.steps):
                try:
                    fn(*args)
                except Exception as e:
                    self.failed = True
                    sys.stderr.write(f"[posthoc] could not undo {fn.__name__}{args}: {e}; "
                                     f"stopped undoing, the rest is left for the sweep\n")
                    break
        return False


def _discard(staging, undo):
    """The staging folder goes, unless an undo step failed: then it may hold what
    meta.json references, and the sweep decides (_sweep)."""
    if undo.failed:
        sys.stderr.write(f"[posthoc] kept {staging} for the next attach's sweep\n")
    else:
        shutil.rmtree(staging, ignore_errors=True)


def _held(lock):
    return lock if lock is not None else contextlib.nullcontext()


def sentence(text):
    """`text` as one sentence: whitespace collapsed, a full stop, and a capital
    when it starts with a word (a builder's message often starts with a file
    name, "stain.ome.tif: …", which keeps its case)."""
    s = " ".join(str(text).split())
    if not s:
        return s
    if re.match(r"[a-z]+(\s|$)", s):
        s = s[0].upper() + s[1:]
    return s if s[-1] in ".!?" else s + "."


def _refuse(meta):
    why = refusal(meta)
    if why:
        raise AttachError(why)


def _read_bytes(path):
    with open(path, "rb") as f:
        return f.read()


def _parse_meta(raw, dataset_dir):
    try:
        meta = json.loads(raw)
    except ValueError:
        meta = None
    if not isinstance(meta, dict):
        raise AttachError(f"The meta.json of {os.path.basename(dataset_dir)} could not be read.")
    return meta


def _read_meta(dataset_dir):
    try:
        return _parse_meta(_read_bytes(os.path.join(dataset_dir, "meta.json")), dataset_dir)
    except FileNotFoundError:
        raise AttachError(f"{os.path.basename(dataset_dir)} is not a converted dataset "
                          f"(it has no meta.json).") from None


def _write_bytes(path, data):
    """Atomic: a reader sees the old file or the new one, never part of one."""
    tmp = f"{path}.{uuid.uuid4().hex[:8]}.tmp"
    try:
        with open(tmp, "wb") as f:
            f.write(data)
        os.replace(tmp, path)
    except BaseException:
        with contextlib.suppress(OSError):
            os.remove(tmp)
        raise


def _write_json(path, obj):
    _write_bytes(path, json.dumps(obj, indent=1).encode("utf-8"))


def _image_names(dataset_dir, images):
    """Every name a new image id or layer must avoid: the layers meta lists, the
    ids of the images the viewer shows (some inferred from loose layers), and the
    folders already under images/ (one a failed CLI run left would be tiled over)."""
    names = {l.get("name") for l in (images or {}).get("layers") or [] if isinstance(l, dict)}
    names |= {g["id"] for g in image_groups(images)}
    with contextlib.suppress(OSError):
        names |= set(os.listdir(os.path.join(dataset_dir, "images")))
    names.discard(None)
    return names


def _free_id(base, taken):
    """`base`, else base_2, base_3 ... Each candidate goes through imagefiles._slug,
    as build_layers will put it, so the id written is the id checked here."""
    from backend.imagefiles import _slug
    cand, k = _slug(base, "image"), 1
    while cand in taken:
        k += 1
        cand = _slug(f"{base[:40 - len(str(k)) - 1]}_{k}", "image")
    return cand


def _tag():
    return f"{_HOST}-{os.getpid()}-{uuid.uuid4().hex[:12]}"


def _new_staging(dataset_dir):
    _sweep(dataset_dir)
    path = os.path.join(dataset_dir, _STAGING + _tag())
    os.mkdir(path)
    return path


# ---- leftovers of attaches that did not finish --------------------------------

def _abandoned(path, entry):
    """Is a leftover nobody's any more. One named for this computer is judged by
    its process alone (gone = abandoned, however young or old the folder looks: a
    rename keeps the moved folder's own mtime, so a table moved aside a moment ago
    can read as days old). One named for another computer, or not named the way
    this module names them, only once it is _LEFTOVER_MAX_AGE_S old."""
    rest = entry[len(_STAGING if entry.startswith(_STAGING) else _OLD_TX):]
    parts = rest.rsplit("-", 2)
    if len(parts) == 3 and parts[0] == _HOST and parts[1].isdigit():
        pid = int(parts[1])
        if pid == os.getpid():
            return False
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        except OSError:
            pass                                # someone else's process: alive
        return False
    try:
        return time.time() - os.lstat(path).st_mtime > _LEFTOVER_MAX_AGE_S
    except OSError:
        return False


def _sweep(dataset_dir):
    """Abandoned leftovers (_abandoned): what meta.json, re-read, still references
    goes back in its place, the rest is deleted. Moved-aside tables first, so a
    staged product never takes the place of the table meta.json describes."""
    found = sorted((e for e in os.listdir(dataset_dir) if e.startswith((_STAGING, _OLD_TX))
                    and _abandoned(os.path.join(dataset_dir, e), e)),
                   key=lambda e: not e.startswith(_OLD_TX))
    if not found:
        return
    try:
        meta = _read_meta(dataset_dir)
    except AttachError:
        return                                  # nothing is judged against an unreadable meta.json
    for entry in found:
        path = os.path.join(dataset_dir, entry)
        try:
            if entry.startswith(_OLD_TX):
                _put_back_transcripts(dataset_dir, path, meta)
            else:
                _put_back_images(dataset_dir, path, meta)
                _put_back_transcripts(dataset_dir, os.path.join(path, "transcripts"), meta)
        except OSError as e:
            sys.stderr.write(f"[posthoc] could not put back what {path} holds: {e}\n")
            continue
        shutil.rmtree(path, ignore_errors=True)


def _put_back_images(dataset_dir, staging, meta):
    """Move back under images/ each staged layer meta.json lists that is missing there."""
    listed = {l.get("name") for l in (meta.get("images") or {}).get("layers") or []
              if isinstance(l, dict)}
    try:
        names = os.listdir(os.path.join(staging, "images"))
    except OSError:
        return
    for n in names:
        dst = os.path.join(dataset_dir, "images", n)
        if n in listed and not os.path.lexists(dst):
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            os.rename(os.path.join(staging, "images", n), dst)


def _put_back_transcripts(dataset_dir, table, meta):
    """Make a leftover transcripts table <dataset>/transcripts again when meta.json
    lists transcripts and that folder is missing, or is not the table meta.json
    describes while this one is: the states a commit stopped half way leaves.
    Which table meta.json describes, its genes.bin says: record_bytes.genes x
    n_total bytes."""
    tx = meta.get("transcripts")
    if not isinstance(tx, dict) or not os.path.isdir(table):
        return
    final = os.path.join(dataset_dir, "transcripts")
    try:
        want = int((tx.get("record_bytes") or {}).get("genes") or 6) * int(tx["n_total"])
    except (KeyError, TypeError, ValueError):
        want = None
    fits = want is None or _size(os.path.join(table, "genes.bin")) == want
    if not os.path.lexists(final):
        if fits:
            os.rename(table, final)
    elif fits and want is not None and _size(os.path.join(final, "genes.bin")) != want:
        stray = os.path.join(dataset_dir, _OLD_TX + _tag())
        os.rename(final, stray)
        os.rename(table, final)
        shutil.rmtree(stray, ignore_errors=True)


def _size(path):
    try:
        return os.path.getsize(path)
    except OSError:
        return -1
