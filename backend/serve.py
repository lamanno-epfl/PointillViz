"""
Dev server for PointillViz. Combines:

  - HTTP Range-aware static file serving (for cells.bin / gene_counts.bin /
    obsm_*.bin via the browser's per-gene byte-range fetches)
  - Frontend at `/` (frontend/index.html)
  - Tiny JSON API at `/api/...` for introspect / convert / region_summary

Usage:
    python -m backend.serve [port]            # default port 8090

Routes:
    GET  /                                   → frontend/index.html
    GET  /static/...                         → frontend/<path>
    GET  /datasets/<name>/<file>             → datasets/<name>/<file> (Range OK)
    GET  /api/datasets                       → list (manifest.json)
    GET  /api/file_dialog                    → {available, reason}: can this page get the computer's file dialog
    POST /api/file_dialog                    → {kind: h5ad|table|store} → {id}: the dialog is open (backend/filedialog.py)
    GET  /api/file_dialog/result?id=…&wait=s → {state: open|done|cancelled|failed|gone, paths?, error?}
    POST /api/file_dialog/cancel             → {id?} → the open dialog is closed
    GET  /api/browse?path=…&kind=…           → one server folder for the in-page file browser (backend/fileroot.py)
    POST /api/introspect                     → {h5ad_path (or a SpatialData store's path)} → schema
    POST /api/introspect_table               → {path, cell_extent?} → transcripts table columns
    POST /api/introspect_image               → {path, cell_extent?, units?} → an image file's size, channels, scale hint
    POST /api/introspect_mask                → {path, label_image?, h5ad_path, spatial_key?, scale?, offset?, link?} → label masks, link proposal
    POST /api/validate_colors                → {h5ad_path, pairs} → color validation
    POST /api/validate_hierarchy             → {h5ad_path | h5ad_paths, leaf?, columns} → nesting check + tree
    POST /api/convert                        → {h5ad_path, schema} → dataset
    POST /api/region_summary                 → {dataset, cell_indices, geometry?, atlas_composition?} → summary
    POST /api/region_compare                 → {dataset, a, b, part, atlas_composition?} → region A vs B (backend/region.py)
    POST /api/surface_depth                  → {dataset, axis_scale?} → per-cell depth
    POST /api/multiomics/<op>                → features|feature|coupling (backend/multiomics.py)
    POST /api/qc/compute                     → {dataset} → qc.json backfill job
    GET  /api/qc/job?id=…                    → backfill job progress
    GET  /api/datasets/<name>/layers         → its images, boundary kinds, transcripts; why it takes none; busy
    POST /api/datasets/<name>/attach         → {layer: image|transcripts|boundaries, path, …} → a job adding the layer
    POST /api/datasets/<name>/inspect_boundaries → {path, label_image?, shapes?, h5ad_kind?, link?, scale?, offset?} → how a boundaries file would attach
    GET  /api/attach/job?id=…|dataset=…      → an attach job's progress and outcome
    POST /api/attach/cancel                  → {job_id} → stop a queued or building attach job
    POST /api/datasets/<name>/rename         → {title} → renamed everywhere; the old name answers for the rest of the run
    GET  /api/examples                       → the example datasets' catalog, each with its state (backend/examples.py)
    POST /api/examples/download              → {slug} → {job}: download, verify, extract and convert one example
    GET  /api/examples/job?id=…[&brief=1]    → {job}: phase, bytes, total, fraction, speed, message, describe, dataset
    POST /api/examples/cancel                → {job} → {job}: a download stops; a conversion ends first
    POST /api/qc/adata_structure             → {dataset, section?} → AnnData category listing
    POST /api/qc/adata_preview               → {dataset, section?, category, key?, limit?} → bounded preview
    POST /api/wizard/adata_preview           → {h5ad_path, category, key?, limit?} → bounded preview of the wizard's file
    POST /api/qc/adata_stats                 → {dataset, section?, category, key?} → on-demand field statistics
    GET  /api/plugins?dataset=…              → installed community tools
    GET  /api/plugins/system                 → GPU, pixi, whether tools can share our env
    GET  /api/plugins/source?id=…            → one tool's manifest + source
    GET  /api/plugins/preview?id=…           → one tool's preview.svg, CSP-locked
    GET  /api/plugins/store[?fresh=1]        → the online store's tools (registry index)
    GET  /api/pathways/search?source=…&q=…   → Reactome or GO pathways by name (backend/pathways.py)
    GET  /api/pathways/genes?source=…&id=…&species=…&evidence=… → one pathway's genes in that species
    GET  /api/pathways/aliases?dataset=…&species=… → its gene names against current symbols
    POST /api/expression/norm                → {dataset, atlas_composition?} → each cell's CP10K scale, each gene's mean log1p(CP10K)
    POST /api/niche_counts                   → {dataset, field, atlas_composition?} → (niche × cell type) counts per section
    GET  /api/plugins/store/readme?id=…      → one store tool's README
    GET  /api/plugins/store/preview?id=…     → one store tool's preview.svg, CSP-locked
    POST /api/plugins/install/check          → what a shared install would change
    POST /api/plugins/install                → start an install job (store or upload)
    GET  /api/plugins/jobs?id=…              → an install job's progress and outcome
    POST /api/plugins/uninstall              → remove an installed tool
    POST /api/plugins/run                    → run one tool in a subprocess
    POST /api/plugins/cancel                 → stop a run by its run_id
    POST /api/plugins/validate               → re-run the gates on an install
"""

from __future__ import annotations

import html
import http.server
import io
import ipaddress
import json
import os
import re
import shutil
import signal
import socketserver
import stat as stat_module
import sys
import tempfile
import threading
import time
import traceback
import uuid
from collections import defaultdict


HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
FRONTEND_DIR = os.path.join(ROOT, "frontend")
DATASETS_DIR = os.path.join(ROOT, "datasets")
UPLOADS_DIR = os.path.join(ROOT, "uploads")
os.makedirs(DATASETS_DIR, exist_ok=True)
os.makedirs(UPLOADS_DIR, exist_ok=True)


# Guards mutations to datasets/manifest.json from the DELETE endpoint.
# convert.py owns its own (single-writer) manifest update path; this lock is
# only used by serve.py when it needs to mutate the manifest itself.
_MANIFEST_LOCK = threading.Lock()

# In-process cache for the (expensive, per-dataset) surface-depth reconstruction.
# Keyed by dataset+cell-count+coord-mtime+axis-scale so a min/max change or a
# camera move never recomputes; bounded to a handful of datasets.
_SURFACE_DEPTH_CACHE: dict = {}
_SURFACE_DEPTH_LOCK = threading.Lock()

# In-process cache + dedup for /api/qc/adata_stats (backend/adata_model.py's
# get_stats — the one AnnData Explorer operation that scans a whole field,
# only on an explicit "Calculate statistics" click). Keyed by
# (realpath, st_size, st_mtime_ns, category, key) so the cache is invalidated
# the moment the SOURCE FILE actually changes underneath a stale dataset dir
# — not by a TTL, which would either serve stale numbers or recompute a
# multi-minute scan needlessly. `_ADATA_STATS_INFLIGHT` maps that same key to
# a threading.Event: a second request for the field already being computed
# waits on the Event and reads the first request's result from the cache
# instead of starting its own redundant scan (double-click / two tabs on the
# same field). Unbounded size is acceptable — one entry per (file, field)
# actually opened by a user, not per request.
_ADATA_STATS_CACHE: dict = {}
_ADATA_STATS_INFLIGHT: dict = {}
_ADATA_STATS_LOCK = threading.Lock()

# Atlas imports run for minutes, far longer than a browser is willing to hold
# a request open, so they run on a background thread and the client polls.
# Entries are {status, pct, msg, log[], result, error} keyed by job id.
_ATLAS_JOBS: dict[str, dict] = {}
_ATLAS_JOBS_LOCK = threading.Lock()
# QC backfill jobs. A dataset can arrive without a qc.json, and "no file" is
# not the same statement as "this data has no quality metrics" — so the viewer
# asks for one to be computed the first time such a dataset is opened. The
# computation needs only the CONVERTED dataset (gene_counts.bin, cells.bin),
# never the original .h5ad, but it is a full O(nnz) pass, which on an atlas is
# far too long to hold a request open, so it runs on a thread and the client
# polls, exactly like an atlas import. That is also why there is no cell-count
# refusal: a minute on a background thread is a far better answer than telling
# someone their atlas is too big to ever show QC.
#
# Deliberately a SEPARATE table from _ATLAS_JOBS rather than one shared one:
#   * the records differ — an atlas job carries log[] and a build report, a QC
#     job carries the dataset name — and separate tables keep each endpoint's
#     404 truthful, instead of /api/atlas/job answering with a record its caller
#     cannot interpret;
#   * QC needs a second index with no atlas analogue (_QC_JOBS_BY_DATASET), so
#     two clients opening the same dataset at once join one computation rather
#     than racing to write the same qc.json.
# Both indices are guarded by the one lock, so "is there a job for this dataset"
# and "register this job" are a single atomic decision.
_QC_JOBS: dict[str, dict] = {}
_QC_JOBS_BY_DATASET: dict[str, str] = {}
_QC_JOBS_LOCK = threading.Lock()

# Export builds (backend/export_build.py): one folder of the Export sheet
# written as an AnnData bundle on a thread, polled by the sheet. One build per
# dataset at a time; terminal records live for a while so a late poll still
# finds its answer.
_EXPORT_JOBS: dict[str, dict] = {}
_EXPORT_JOBS_LOCK = threading.Lock()
_EXPORT_JOB_TTL_S = 900.0
# Dedupe is per-dataset, so N different datasets requested at once would spawn N
# scanner threads — and an atlas-scale scan has a sizeable memory peak. Two at a
# time bounds the worst case at two such peaks while still overlapping a slow
# atlas with the fast single-section datasets a user is actually clicking
# through. Acquired inside the worker around the scan ONLY, never while holding
# _QC_JOBS_LOCK: a queued job stays honestly "running" and its progress simply
# starts late.
_QC_SEMAPHORE = threading.BoundedSemaphore(2)
# How long a finished job stays readable. Long enough that a poller which
# stalled (backgrounded tab, slow network) still learns the outcome; short
# enough that a day-long session cannot accumulate records without bound.
_QC_JOB_TTL_S = 600.0

# UMAP Communities (see backend/communities.py). HDBSCAN over a stored 2D
# embedding is seconds on a small section and can be a minute or more at the
# 1 M-cell ceiling, so it runs on a thread and the client polls — the same
# shape as the QC backfill above, and a THIRD separate table for the same
# reason that one is separate from _ATLAS_JOBS: the records differ (this one
# carries the cache key a finished run wrote) and separate tables keep each
# endpoint's 404 truthful.
#
# The dedupe index is keyed by the COMMUNITY CACHE KEY, not by dataset: that
# key already covers dataset, embedding, embedding-file fingerprint, HDBSCAN
# parameters and algorithm version, so two clients asking for the same preset
# join one computation while a second preset on the same dataset legitimately
# runs as its own job. Both indices are guarded by the one lock, so "is this
# already running" and "register it" are a single atomic decision.
_COMMUNITY_JOBS: dict[str, dict] = {}
_COMMUNITY_JOBS_BY_KEY: dict[str, str] = {}
_COMMUNITY_JOBS_LOCK = threading.Lock()
# HDBSCAN's minimum spanning tree is the memory peak, and it scales with the
# point count rather than with the number of requests. Two at a time keeps a
# pair of large runs from meeting in RAM while a small section still starts
# immediately. Acquired inside the worker only, never while holding the table
# lock, so a queued job stays honestly "running".
_COMMUNITY_SEMAPHORE = threading.BoundedSemaphore(2)
_COMMUNITY_JOB_TTL_S = 600.0


def _reap_community_jobs(now: float) -> None:
    """Drop finished community jobs past the TTL. Caller MUST hold the lock.

    Only terminal jobs are eligible — a run near the cell ceiling legitimately
    takes minutes, and reaping a live job would strand its poller.
    """
    for jid in [jid for jid, j in _COMMUNITY_JOBS.items()
                if j["finished_at"] is not None
                and now - j["finished_at"] > _COMMUNITY_JOB_TTL_S]:
        _COMMUNITY_JOBS.pop(jid, None)
    for k in [k for k, jid in _COMMUNITY_JOBS_BY_KEY.items()
              if jid not in _COMMUNITY_JOBS]:
        _COMMUNITY_JOBS_BY_KEY.pop(k, None)


# Per-dataset locks for meta.json (and obsm index json) atomic patches.
# Acquire _DATASET_LOCKS_GUARD only briefly to look up / create the per-dataset
# lock; hold the per-dataset lock for the duration of the patch.
_DATASET_LOCKS: dict[str, threading.Lock] = {}
_DATASET_LOCKS_GUARD = threading.Lock()

# Hex color regex for meta_patch validation.
_HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
# Dataset name guard — alphanumeric, _, ., -, no path separators or `..`.
_NAME_SAFE_RE = re.compile(r"^[A-Za-z0-9_.-]+$")


def _dataset_lock(name: str) -> threading.Lock:
    with _DATASET_LOCKS_GUARD:
        lk = _DATASET_LOCKS.get(name)
        if lk is None:
            lk = threading.Lock()
            _DATASET_LOCKS[name] = lk
        return lk


def _reap_qc_jobs(now: float) -> None:
    """Drop QC job records that finished more than the TTL ago.

    Caller MUST hold _QC_JOBS_LOCK. Only terminal jobs are eligible — a running
    job is never reaped however long it has been going, because an atlas scan
    legitimately takes a while and a slower filesystem could take longer still.
    """
    for jid in [jid for jid, j in _QC_JOBS.items()
                if j["finished_at"] is not None and now - j["finished_at"] > _QC_JOB_TTL_S]:
        _QC_JOBS.pop(jid, None)
    # The worker clears its own dedupe entry, so this is only a backstop against
    # a dangling name pointing at a record that no longer exists.
    for name in [n for n, jid in _QC_JOBS_BY_DATASET.items() if jid not in _QC_JOBS]:
        _QC_JOBS_BY_DATASET.pop(name, None)


def _is_safe_dataset_name(name: str) -> bool:
    """Path-traversal guard — must match the safe-name regex and resolve to a
    folder strictly INSIDE DATASETS_DIR. A name starting with "." is refused:
    "." is datasets/ itself (a DELETE of it would empty every dataset), ".." its
    parent, and the rest are hidden folders no listing shows (the rename
    journal, a delete in progress)."""
    if not name or not _NAME_SAFE_RE.match(name) or name.startswith("."):
        return False
    folder = os.path.normpath(os.path.join(DATASETS_DIR, name))
    return folder.startswith(os.path.abspath(DATASETS_DIR) + os.sep)


# ---- Datasets that are being changed, and the lock their commits take -------
# An attach job (post-hoc layers, below) claims its dataset from submit to its
# end, a rename while it runs, a delete while it runs; while one holds the
# claim the others answer 409 {"reason": "busy"}. A delete in the middle of an
# attach would otherwise pull the folder out from under the build, whose
# staging folder would then make the dataset's folder again.
# _DATASET_BUSY: name -> {"what": "attach"|"rename"|"delete"|"convert"|"export", "reason", "job_id"}.
_DATASET_BUSY: dict[str, dict] = {}
_DATASET_BUSY_LOCK = threading.Lock()


def _claim_dataset(name, what, reason, job_id=None):
    """Claim `name`. None when it is now ours; else a copy of the claim in the way."""
    with _DATASET_BUSY_LOCK:
        held = _DATASET_BUSY.get(name)
        if held is not None:
            return dict(held)
        _DATASET_BUSY[name] = {"what": what, "reason": reason, "job_id": job_id}
        return None


def _release_dataset(name, job_id=None) -> None:
    """Drop the claim on `name` that was made with this job_id (None for a claim
    made without one), so a late release can never drop somebody else's claim."""
    with _DATASET_BUSY_LOCK:
        held = _DATASET_BUSY.get(name)
        if held is not None and held.get("job_id") == job_id:
            del _DATASET_BUSY[name]


def _busy_error(held: dict) -> dict:
    return {"error": f"This dataset is busy ({held.get('reason')}); try again when that has "
                     f"finished.", "reason": "busy"}


class _CommitLock:
    """What a commit to a dataset's meta.json and the manifest holds: the manifest
    lock, then the dataset's own lock. Always in this order, everywhere, so two
    commits can never wait on each other. Reusable, one `with` at a time."""

    def __init__(self, name):
        self._locks = (_MANIFEST_LOCK, _dataset_lock(name))

    def __enter__(self):
        self._locks[0].acquire()
        try:
            self._locks[1].acquire()
        except BaseException:
            self._locks[0].release()
            raise
        return self

    def __exit__(self, *exc):
        self._locks[1].release()
        self._locks[0].release()
        return False


def _commit_lock(name) -> _CommitLock:
    return _CommitLock(name)


# Post-hoc layers: an image, cell boundaries or a transcripts table added to a
# dataset that is already converted (backend/posthoc.py, backend/boundaryattach.py).
# A build takes seconds to minutes, so it runs on a thread and the client polls
# /api/attach/job, like a QC backfill: its own table, so that endpoint's 404 is
# truthful, and a second index for "this dataset's latest job".
_ATTACH_JOBS: dict[str, dict] = {}
_ATTACH_JOBS_BY_DATASET: dict[str, str] = {}
_ATTACH_JOBS_LOCK = threading.Lock()
# One at a time, server-wide. Each job builds in a process of its own
# (_attach_in_child), and tiling an image forks up to 48 workers there and keeps
# the channel's whole pyramid in /dev/shm (gigabytes for a large RGB H&E),
# while a transcripts build holds the whole table in memory. Acquired by the
# job's thread, never while holding _ATTACH_JOBS_LOCK, so a waiting job has a
# record to poll and says "queued".
_ATTACH_SEMAPHORE = threading.BoundedSemaphore(1)
_ATTACH_JOB_TTL_S = 600.0
_ATTACH_JOB_KEYS = ("job_id", "dataset", "layer", "status", "pct", "msg", "log", "warnings",
                    "result", "error", "cancellable")
# A build that sends nothing for this long is taken to hang and is stopped,
# though never once its commit has begun. The builders report every channel,
# level or pass.
_ATTACH_SILENCE_S = 15 * 60.0
# How often a job's thread looks for a cancel and for that silence.
_ATTACH_POLL_S = 0.5
_ATTACH_CANCELLED = "Cancelled. The dataset is unchanged."
# job id -> its running build process, while the job's thread relays it. A
# process is in here only until that thread reaps it, so its pid (and group id)
# cannot belong to anything else while it is listed.
_ATTACH_PROCS: dict[str, object] = {}
# Set once the server is closing (_stop_attach_jobs): no new job starts.
_ATTACH_CLOSING = False
_ATTACH_REASONS = {"image": "an image is being added",
                   "transcripts": "transcripts are being added",
                   "boundaries": "cell boundaries are being added"}
# The POST routes that read a file the request names into a dataset, rename one
# or stop such a job. They take the Assistant routes' rule (_agent_route_allowed:
# Host must name loopback, and a page on another site is refused), not the
# wizard file routes' looser one: a rebinding page that passed the same-origin
# checks could otherwise copy any file the user can read into a dataset and
# then fetch it from /datasets/. DELETE /api/datasets/<name> takes it too.
_DATASET_WRITE_RE = re.compile(
    r"^/api/(datasets/[^/]+/(attach|inspect_boundaries|rename|exports(/.*)?)|attach/cancel)$")


def _reap_attach_jobs(now: float) -> None:
    """Drop finished attach jobs past the TTL. Caller MUST hold _ATTACH_JOBS_LOCK."""
    for jid in [jid for jid, j in _ATTACH_JOBS.items()
                if j["finished_at"] is not None and now - j["finished_at"] > _ATTACH_JOB_TTL_S]:
        _ATTACH_JOBS.pop(jid, None)
    for name in [n for n, jid in _ATTACH_JOBS_BY_DATASET.items() if jid not in _ATTACH_JOBS]:
        _ATTACH_JOBS_BY_DATASET.pop(name, None)


def _attach_update(job_id: str, **fields) -> None:
    with _ATTACH_JOBS_LOCK:
        job = _ATTACH_JOBS.get(job_id)
        if job is not None:
            job.update(fields)


def _attach_progress(job_id: str, name: str):
    """progress(pct, msg) for one attach job: pct monotonic and below 100 until
    the job is done, a WARN line a warning, any other line the current step."""
    def progress(pct, msg):
        text = str(msg)
        print(f"  [attach {name}] [{int(pct or 0):3d}%] {text}", flush=True)
        with _ATTACH_JOBS_LOCK:
            job = _ATTACH_JOBS.get(job_id)
            if job is None or job["status"] != "running":
                return
            if pct is not None:
                job["pct"] = max(job["pct"], min(99, int(pct)))
            if "WARN:" in text:
                job["warnings"].append(" ".join(text.split("WARN:", 1)[1].split()))
                del job["warnings"][:-100]
            elif text.strip():
                job["msg"] = text.strip()
            # The log is a UI convenience, not a record: capped like an atlas job's.
            job["log"].append(text)
            if len(job["log"]) > 400:
                del job["log"][:100]
    return progress


def _attach_busy(name: str):
    """The `busy` field of GET /api/datasets/<name>/layers."""
    with _DATASET_BUSY_LOCK:
        held = dict(_DATASET_BUSY[name]) if name in _DATASET_BUSY else None
    if held is None:
        return None
    job = None
    if held.get("job_id"):
        with _ATTACH_JOBS_LOCK:
            job = dict(_ATTACH_JOBS.get(held["job_id"]) or {})
    status = (job or {}).get("status")
    return {"job_id": held.get("job_id"), "layer": (job or {}).get("layer"),
            "status": status if status in ("queued", "running") else
            ("queued" if held.get("job_id") else "running"),
            "reason": held.get("reason")}


def _kill_attach_process(proc) -> None:
    """SIGKILL a job's build process and the pool it forked: one process group,
    which child_main makes first thing (os.setpgrp). Until it has, the process is
    still in the server's own group, which must never be signalled: then it goes
    alone (it has forked nothing yet)."""
    try:
        if proc.exitcode is not None:             # gone already
            return
        pid = proc.pid
        if os.getpgid(pid) == pid:
            os.killpg(pid, signal.SIGKILL)
        else:
            os.kill(pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass


def _attach_should_stop(job_id: str, layer: str, last: float):
    """(msg, error) when a job's build must be stopped now: it was cancelled, or
    it has sent nothing for _ATTACH_SILENCE_S. Never once its commit has begun."""
    with _ATTACH_JOBS_LOCK:
        job = _ATTACH_JOBS.get(job_id) or {}
        if job.get("committing"):
            return None
        if job.get("cancel"):
            return "Cancelled", _ATTACH_CANCELLED
    if time.monotonic() - last > _ATTACH_SILENCE_S:
        return "Failed", (f"Adding the {layer} stopped responding for {_ATTACH_SILENCE_S / 60:g} "
                          f"minutes and was stopped. The dataset is unchanged.")
    return None


def _attach_begin_commit(job_id: str) -> bool:
    """Mark a job as committing, unless a cancel came first. From here on it cannot
    be stopped: the layer is being written into the dataset."""
    with _ATTACH_JOBS_LOCK:
        job = _ATTACH_JOBS.get(job_id)
        if job is None or job.get("cancel"):
            return False
        job.update(committing=True, cancellable=False)
        return True


def _attach_in_child(job_id: str, name: str, folder: str, layer: str, path: str,
                     args: dict) -> dict:
    """Run one attach in a spawned process (backend.posthoc.child_main says why) and
    relay what it says: progress into the job record; its commit-lock requests to
    _commit_lock(name), held here in the server; its outcome. Looks every
    _ATTACH_POLL_S for a cancel and for silence, and then kills the process group.
    Returns the job's final fields."""
    import multiprocessing
    from backend import posthoc
    ctx = multiprocessing.get_context("spawn")
    here, there = ctx.Pipe()
    # Not a daemon: a daemonic process may not start the pool an image build forks.
    proc = ctx.Process(target=posthoc.child_main, args=(there, layer, folder, path, args),
                       name=f"attach-{name[:32]}")
    # Started and listed under the jobs' lock, so a shutdown either sees it or
    # finds the job cancelled before it starts.
    with _ATTACH_JOBS_LOCK:
        if (_ATTACH_JOBS.get(job_id) or {}).get("cancel"):
            here.close()
            there.close()
            return {"status": "error", "msg": "Cancelled", "error": _ATTACH_CANCELLED}
        try:
            proc.start()
        except BaseException:
            here.close()
            raise
        finally:
            there.close()                         # the child's end of the pipe
        _ATTACH_PROCS[job_id] = proc
    progress = _attach_progress(job_id, name)
    lock, outcome, last = None, None, time.monotonic()
    try:
        while outcome is None:
            stop = _attach_should_stop(job_id, layer, last)
            if stop:
                _kill_attach_process(proc)
                outcome = {"status": "error", "msg": stop[0], "error": stop[1]}
                break
            if not here.poll(_ATTACH_POLL_S):
                continue
            try:
                msg = here.recv()
            except (EOFError, OSError):
                break
            last = time.monotonic()
            if msg[0] == "progress":
                progress(msg[1], msg[2])
            elif msg[0] == "lock":
                if lock is None:                  # never twice: the locks do not nest
                    if not _attach_begin_commit(job_id):
                        _kill_attach_process(proc)        # cancelled: no commit
                        outcome = {"status": "error", "msg": "Cancelled",
                                   "error": _ATTACH_CANCELLED}
                        break
                    lock = _commit_lock(name)
                    lock.__enter__()
                here.send("locked")
            elif msg[0] == "unlock" and lock is not None:
                lock.__exit__(None, None, None)
                lock = None
            elif msg[0] == "done":
                outcome = {"status": "done", "pct": 100, "msg": "Done", "error": None,
                           "result": {"summary": msg[1]}}
            elif msg[0] == "error":
                outcome = {"status": "error", "msg": "Failed", "error": msg[1]}
    finally:
        if lock is not None:                      # it ended inside its commit
            lock.__exit__(None, None, None)
        here.close()
        with _ATTACH_JOBS_LOCK:                   # unlisted before it is reaped below
            _ATTACH_PROCS.pop(job_id, None)
            cancelled = (_ATTACH_JOBS.get(job_id) or {}).get("cancel")
        # Once it has said how it ended (or was killed), its commit and clean-up are
        # behind it, and a process that does not exit must not keep the slot.
        proc.join(None if outcome is None else 60)
        if proc.is_alive():
            _kill_attach_process(proc)
            proc.join()
    if outcome is None and cancelled:             # killed by _stop_attach_jobs
        return {"status": "error", "msg": "Cancelled", "error": _ATTACH_CANCELLED}
    return outcome or {"status": "error", "msg": "Failed",
                       "error": f"Adding the {layer} stopped unexpectedly "
                                f"(its process exited with code {proc.exitcode})."}


def _run_attach_job(job_id: str, name: str, folder: str, layer: str, path: str,
                    args: dict) -> None:
    """The thread of one attach job. Holds the server-wide slot while its process
    builds, and releases the dataset's claim at the end, whatever the end is. A
    job cancelled while it waited for the slot never starts (its record was
    finished by the cancel)."""
    outcome = {"status": "error", "msg": "Failed",
               "error": "The job stopped before it finished."}
    acquired = False
    try:
        if not _ATTACH_SEMAPHORE.acquire(blocking=False):
            with _ATTACH_JOBS_LOCK:
                job = _ATTACH_JOBS.get(job_id)
                if job is not None and job["status"] == "queued" and not job.get("cancel"):
                    job["msg"] = "Waiting for another layer to finish"
            _ATTACH_SEMAPHORE.acquire()
        acquired = True
        with _ATTACH_JOBS_LOCK:
            job = _ATTACH_JOBS.get(job_id)
            if job is None or job.get("cancel"):
                outcome = None
                return
            job.update(status="running", msg="Starting")
        outcome = _attach_in_child(job_id, name, folder, layer, path, args)
    except Exception as exc:                                  # noqa: BLE001
        sys.stderr.write(traceback.format_exc())
        outcome = {"status": "error", "msg": "Failed",
                   "error": f"Adding the {layer} failed ({type(exc).__name__}: {exc})."}
    finally:
        if acquired:
            _ATTACH_SEMAPHORE.release()
        if acquired and (outcome is None or outcome.get("status") != "done"):
            _sweep_after_attach(folder, layer)
        # Released before the record says "done", so a client that sees "done"
        # can attach the next layer at once.
        _release_dataset(name, job_id)
        if outcome is not None:
            _attach_update(job_id, finished_at=time.time(), cancellable=False, **outcome)


def _sweep_after_attach(folder: str, layer: str) -> None:
    """What a job that ended without a commit (failed, cancelled, stopped) left in
    its dataset, removed while the job still holds the dataset's claim, so nothing
    else can be at work there: its process is gone, so its staging folder and a
    table it moved aside are abandoned (posthoc._sweep puts back what meta.json
    still names, and deletes the rest), and a boundaries build folder meta.json
    does not name is its own. Otherwise they would wait, a gigabyte of tiles or a
    table perhaps, for the next attach to this dataset."""
    try:
        from backend import posthoc
        posthoc._sweep(folder)
        if layer == "boundaries":
            from backend import boundaryattach
            boundaryattach.sweep_builds(folder)
    except Exception:                                         # noqa: BLE001
        sys.stderr.write(traceback.format_exc())


def _cancel_attach(job_id: str):
    """Cancel one job: ("cancelled" | "committing" | "finished" | "unknown", the
    dataset whose claim the caller releases, for a job that was still queued).
    A queued job is finished here and never starts; a building one is stopped by
    its own thread (_attach_in_child) within _ATTACH_POLL_S."""
    with _ATTACH_JOBS_LOCK:
        job = _ATTACH_JOBS.get(job_id)
        if job is None:
            return "unknown", None
        if job["finished_at"] is not None:
            return "finished", None
        if job.get("committing"):
            return "committing", None
        job.update(cancel=True, cancellable=False)
        if job["status"] != "queued":
            return "cancelled", None
        job.update(status="error", msg="Cancelled", error=_ATTACH_CANCELLED,
                   finished_at=time.time())
        return "cancelled", job["dataset"]


def _stop_attach_jobs(wait_s: float = 60.0) -> None:
    """When the server closes: no new job, every job cancelled (a queued one never
    starts, a building one's process group is killed), a job inside its commit let
    finish for up to `wait_s`, and then whatever process is left killed, so that
    none outlives the server: an orphaned build would still commit minutes later,
    perhaps while another server runs on the same datasets."""
    global _ATTACH_CLOSING
    with _ATTACH_JOBS_LOCK:
        _ATTACH_CLOSING = True
        pending = [jid for jid, j in _ATTACH_JOBS.items() if j["finished_at"] is None]
    for jid in pending:
        state, queued = _cancel_attach(jid)
        if queued:
            _release_dataset(queued, jid)
    deadline = time.monotonic() + wait_s
    while time.monotonic() < deadline:
        with _ATTACH_JOBS_LOCK:
            if not any(j["finished_at"] is None and j["status"] == "running"
                       for j in _ATTACH_JOBS.values()):
                return
        time.sleep(0.1)
    with _ATTACH_JOBS_LOCK:
        for proc in _ATTACH_PROCS.values():
            _kill_attach_process(proc)


def _kill_example_processes() -> None:
    """Every running example conversion killed with its pool, waiting for
    nothing (backend/examples.py runs each in a process group of its own, which
    the terminal's Ctrl+C does not reach, and which would otherwise hold the
    server's exit until it finished)."""
    if _EXAMPLES is not None:
        _EXAMPLES.kill_conversions()


def _kill_attach_processes() -> None:
    """At once, waiting for nothing: main()'s second Ctrl+C ends the process. It
    runs in a signal handler, on the main thread, which may be holding
    _ATTACH_JOBS_LOCK inside _stop_attach_jobs: so a copy, not the lock."""
    for proc in _ATTACH_PROCS.copy().values():
        _kill_attach_process(proc)


# ---- Renaming a dataset (backend/datasetrename.py) --------------------------
# A rename moves the dataset's folder, so nothing may be working in it at that
# moment. Every analysis writes its cache with makedirs(), which would make the
# OLD folder again around the one file (and lose the result), and a request
# that resolved the old path a moment earlier finds nothing. So each POST that
# names a dataset counts as a user of it while it runs (_enter_dataset_use,
# released in do_POST's finally), and a rename is refused while one is
# counted. A request arriving during a rename waits for it (milliseconds;
# never more than _RENAME_WAIT_S, then 409) and goes on to the renamed folder.
# Jobs that outlive their request are checked in their own tables.
#
# The old name answers as the new one for the rest of this run through
# datasetrename's alias table (stdlib only, so importing it here costs a
# viewer-only install nothing): static files, path routes, request bodies.
# DELETE and rename never follow an alias.
from backend import datasetrename                                    # noqa: E402
from backend import fileroot                                         # noqa: E402

_DATASET_USERS: dict[str, int] = {}          # name -> requests working on it now
_DATASET_BUSY_COND = threading.Condition(_DATASET_BUSY_LOCK)
_RENAME_WAIT_S = 5.0
# How long a rename waits for the home Showcase to finish drawing the dataset
# (an atlas takes a while, typically right after an attach changed it).
_RENAME_PLINTH_WAIT_S = 30.0


class _DatasetBusy(Exception):
    """A request's dataset was still being renamed after _RENAME_WAIT_S."""

    def __init__(self, held: dict):
        super().__init__(held.get("reason"))
        self.held = held


def _alias(name):
    """The current name of a dataset asked for by a name it had earlier in this
    run; `name` itself otherwise (and always when a dataset of that name exists)."""
    return datasetrename.resolve_alias(DATASETS_DIR, name)


def _enter_dataset_use(name):
    """Count one request working on `name`, after its alias, and return the name
    it works on. Resolved under the lock the rename claims through, so the answer
    is the folder's name before the rename or after it, never in between."""
    deadline = time.monotonic() + _RENAME_WAIT_S
    with _DATASET_BUSY_COND:
        while True:
            real = _alias(name)
            held = _DATASET_BUSY.get(real)
            if held is None or held.get("what") != "rename":
                _DATASET_USERS[real] = _DATASET_USERS.get(real, 0) + 1
                return real
            left = deadline - time.monotonic()
            if left <= 0:
                raise _DatasetBusy(dict(held))
            _DATASET_BUSY_COND.wait(left)     # releases the lock while it waits


def _leave_dataset_use(name) -> None:
    with _DATASET_BUSY_COND:
        n = _DATASET_USERS.get(name, 0) - 1
        if n > 0:
            _DATASET_USERS[name] = n
        else:
            _DATASET_USERS.pop(name, None)


def _release_rename(name) -> None:
    _release_dataset(name)
    with _DATASET_BUSY_COND:
        _DATASET_BUSY_COND.notify_all()       # the requests that waited it out


def _jobs_on(name):
    """Why a job that outlives its request is working on `name`, or None. (An
    attach holds the dataset's claim; a Showcase build is checked under its own
    lock by the rename.)"""
    with _QC_JOBS_LOCK:
        jid = _QC_JOBS_BY_DATASET.get(name)
        if jid and (_QC_JOBS.get(jid) or {}).get("status") == "running":
            return "its quality metrics are being computed"
    with _COMMUNITY_JOBS_LOCK:
        if any(j.get("dataset") == name and j.get("status") == "running"
               for j in _COMMUNITY_JOBS.values()):
            return "UMAP communities are being computed for it"
    return None


def _rekey_after_rename(old: str, new: str) -> None:
    """The server's own records of `old` follow it: an attach job asked for by
    dataset name, the dataset of finished job records, the per-dataset lock."""
    for lock, table in ((_QC_JOBS_LOCK, _QC_JOBS), (_COMMUNITY_JOBS_LOCK, _COMMUNITY_JOBS),
                        (_ATTACH_JOBS_LOCK, _ATTACH_JOBS)):
        with lock:
            for job in table.values():
                if job.get("dataset") == old:
                    job["dataset"] = new
    with _ATTACH_JOBS_LOCK:
        if old in _ATTACH_JOBS_BY_DATASET:
            _ATTACH_JOBS_BY_DATASET[new] = _ATTACH_JOBS_BY_DATASET.pop(old)
    with _DATASET_LOCKS_GUARD:
        _DATASET_LOCKS.pop(old, None)
    # The example that built it, when one did.
    try:
        _examples().dataset_renamed(old, new)
    except Exception as exc:                                    # noqa: BLE001
        sys.stderr.write(f"[examples] the record of {old} did not follow its rename: {exc}\n")


# In-process analysis caches keyed by a dataset's FOLDER PATH and nothing about
# its files: colocalize's KD-trees, moran's neighbour graphs, lr's expression
# statistics, spatial_tools' tissue maps. Once a folder is renamed or deleted, a
# new dataset can take its path in the same run and would be answered from the
# old one's entries. Only modules already loaded are looked at.
_FOLDER_KEYED_CACHES = (("backend.colocalize", "_tree_cache"), ("backend.moran", "_graph_cache"),
                        ("backend.lr", "_stats_cache"), ("backend.lr", "_kernel_cache"),
                        ("backend.lr", "_bandwidth_cache"), ("backend.lr", "_vec_cache"),
                        ("backend.lr", "_global_cache"), ("backend.lr", "_pair_cache"),
                        ("backend.spatial_tools", "_MAP_CACHE"))


def _remove_doomed(path: str) -> None:
    """Remove a deleted dataset's folder, moved aside as .deleting-<token>. A
    link (a dataset kept elsewhere, linked in) loses only the link."""
    if os.path.islink(path):
        os.unlink(path)
        return
    shutil.rmtree(path, ignore_errors=True)
    if os.path.lexists(path):
        sys.stderr.write(f"[delete] could not remove all of {path}; it goes at the next start\n")


def _forget_folder_caches(folder: str) -> None:
    paths = {folder, os.path.realpath(folder)}
    for module, attr in _FOLDER_KEYED_CACHES:
        cache = getattr(sys.modules.get(module), attr, None)
        if isinstance(cache, dict):
            for key in list(cache):
                if isinstance(key, tuple) and key and key[0] in paths:
                    cache.pop(key, None)


def _rename_in_assistant(old: str, new: str) -> None:
    """Live Assistant sessions looking at the renamed dataset follow it: the
    dataset their next tool call names, and the two per-message records their
    tools read it back from (runs/<session>/selection.json and
    view_context.json, which a tool refuses when they name another dataset).
    The session's log (events.jsonl) is history and is never rewritten."""
    agent = sys.modules.get("backend.agent")
    if agent is None:
        return
    with agent._LOCK:
        sessions = list(agent._SESSIONS.values())
    for session in sessions:
        context = getattr(session, "context", None)
        if not isinstance(context, dict) or context.get("dataset") != old:
            continue
        context["dataset"] = new
        for fname in ("selection.json", "view_context.json"):
            path = os.path.join(session.run_dir, fname)
            try:
                with open(path) as f:
                    record = json.load(f)
                if isinstance(record, dict) and record.get("dataset") == old:
                    _atomic_write_json(path, dict(record, dataset=new))
            except (OSError, ValueError):
                pass


_PNG_SIG = b"\x89PNG\r\n\x1a\n"


def _thumbnail_status(name: str):
    """Return (has_valid_thumbnail, version). Valid ⇔ the path resolves inside
    DATASETS_DIR, is a non-empty regular file, and begins with the PNG
    signature. `version` is the integer mtime (a stable cache-bust token)."""
    if not _is_safe_dataset_name(name):
        return False, None
    path = os.path.join(DATASETS_DIR, name, "thumbnail.png")
    real = os.path.realpath(path)
    root = os.path.realpath(DATASETS_DIR)
    if real != root and not real.startswith(root + os.sep):
        return False, None
    try:
        if not os.path.isfile(real) or os.path.getsize(real) == 0:
            return False, None
        with open(real, "rb") as f:
            if f.read(8) != _PNG_SIG:
                return False, None
        return True, int(os.path.getmtime(real))
    except OSError:
        return False, None


# Upper bound for an uploaded Viewer-capture PNG (640×400 RGBA is well under
# this; the ceiling only guards against a pathological payload).
_THUMBNAIL_MAX_BYTES = 4 * 1024 * 1024
_THUMBNAIL_W = 640
_THUMBNAIL_H = 400


def _png_dimensions(data: bytes):
    """(width, height) parsed from a PNG's IHDR chunk, or None if the bytes are
    not a well-formed PNG. Pure stdlib — no Pillow — matching thumbnail.py's own
    dependency-free convention. IHDR always comes first: 8-byte signature, then
    a 4-byte length + 'IHDR' tag, then width/height as big-endian uint32s."""
    if len(data) < 24 or data[:8] != _PNG_SIG:
        return None
    if data[12:16] != b"IHDR":
        return None
    width = int.from_bytes(data[16:20], "big")
    height = int.from_bytes(data[20:24], "big")
    return width, height


def _thumbnail_meta(name: str) -> dict:
    """Preview-status sidecar for a dataset: {"source", "base_angle"}.

    Stored in datasets/<name>/thumbnail.json — a small UI/preview record kept
    SEPARATE from meta.json so no scientific metadata is ever touched. Absent or
    malformed ⇒ treated as the conversion-generated fallback at base angle 0
    (the conversion-time generator writes no sidecar)."""
    default = {"source": "generated", "base_angle": 0}
    if not _is_safe_dataset_name(name):
        return default
    path = os.path.join(DATASETS_DIR, name, "thumbnail.json")
    try:
        with open(path) as f:
            obj = json.load(f)
        src = obj.get("source")
        ang = obj.get("base_angle", 0)
        return {
            "source": src if src in ("generated", "viewer_capture") else "generated",
            "base_angle": ang if ang in (0, 90, 180, 270) else 0,
        }
    except (OSError, ValueError):
        return default


def _atomic_write_json(path: str, obj) -> None:
    """Write JSON to <path>.tmp, then os.replace → <path>."""
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(obj, f, indent=1)
    os.replace(tmp, path)


# ---- View previews (Choose-a-View full-screen captures) -------------------
# Static captures of the ACTUAL initial Spatial Viewer / Sample Quality
# Control screens, shown on the two "Choose a View" chooser cards. Stored
# under datasets/<name>/view-previews/, entirely separate from
# thumbnail.png/thumbnail.json (the Home-card preview) — this feature must
# never read, write, or otherwise affect those.
#
# VIEW_PREVIEW_SCHEMA_VERSION exists so a future change to the capture
# COMPOSITION (what's in frame, how it's cropped/scaled) can invalidate every
# stored capture at once: bump it, and _view_preview_status_all's comparison
# against the sidecar's own recorded schema_version makes every existing file
# read back as stale, without deleting anything or touching image bytes.
VIEW_PREVIEW_SCHEMA_VERSION = 1
VIEW_PREVIEW_VIEWS = ("spatial", "qc")
VIEW_PREVIEW_THEMES = ("dark", "light")
VIEW_PREVIEW_W = 960
VIEW_PREVIEW_H = 600
# A composited 960x600 screen capture is comfortably larger than the 640x400
# transparent thumbnail; 6 MiB is a ceiling against a pathological payload,
# not a target — typical captures land well under 500 KiB.
VIEW_PREVIEW_MAX_BYTES = 6 * 1024 * 1024


def adata_model_resolve(dataset_dir: str) -> dict:
    """adata_model.resolve_source_h5ad, imported lazily (anndata is optional)."""
    from backend import adata_model
    return adata_model.resolve_source_h5ad(dataset_dir)


def _dataset_folder_or_404(name: str):
    """Resolve `name` to its dataset folder, or None if it should be answered
    with a 404. Unlike the bare `_is_safe_dataset_name` + `os.path.isdir`
    pairing `_handle_thumbnail_upload` uses (safe there only because it
    writes to a single FIXED filename inside the folder), the view-preview
    endpoints create a whole NEW subdirectory (`<dataset>/view-previews/`)
    the first time they run — for a dataset name that is itself a symlink
    pointing OUTSIDE datasets/, `os.makedirs`/file writes would silently
    follow it there. Resolving and re-confining by realpath, the same way
    _thumbnail_status does for the thumbnail file, closes that off."""
    if not _is_safe_dataset_name(name):
        return None
    folder = os.path.join(DATASETS_DIR, name)
    if not os.path.isdir(folder):
        return None
    real = os.path.realpath(folder)
    root = os.path.realpath(DATASETS_DIR)
    # Strictly inside: a link to datasets/ itself is no dataset folder either.
    if not real.startswith(root + os.sep):
        return None
    return folder


def _view_preview_dir(name: str) -> str:
    return os.path.join(DATASETS_DIR, name, "view-previews")


def _view_preview_path(name: str, view: str, theme: str) -> str:
    return os.path.join(_view_preview_dir(name), f"{view}-{theme}.png")


def _view_preview_status_path(name: str) -> str:
    return os.path.join(_view_preview_dir(name), "status.json")


def _dataset_spatial_fingerprint(name: str):
    """A cheap 'have this dataset's coordinates changed' signal for Spatial-
    preview invalidation — the same (dataset, cells.bin mtime) idiom
    _handle_surface_depth already uses as a cache key for the same reason."""
    if not _is_safe_dataset_name(name):
        return None
    try:
        return str(int(os.path.getmtime(os.path.join(DATASETS_DIR, name, "cells.bin"))))
    except OSError:
        return None


def _dataset_qc_fingerprint(name: str):
    """'Has qc.json changed' signal for QC-preview invalidation. qc.json is
    always rewritten via os.replace (backend/qc.py's compute_and_write_qc),
    so its own mtime is a reliable revision id — the same idiom thumbnail.png
    already uses as its own version token (_thumbnail_status)."""
    if not _is_safe_dataset_name(name):
        return None
    try:
        return str(int(os.path.getmtime(os.path.join(DATASETS_DIR, name, "qc.json"))))
    except OSError:
        return None


def _view_preview_status_all(name: str) -> dict:
    """Status for all four Spatial/QC x dark/light variants of one dataset.

    Each variant is trusted only if its PNG file still exists on disk, is
    non-empty, and begins with the PNG signature — exactly the same
    re-verify-from-disk discipline _thumbnail_status applies to
    thumbnail.png, rather than trusting the sidecar alone."""
    try:
        with open(_view_preview_status_path(name)) as f:
            stored = json.load(f)
        if not isinstance(stored, dict):
            stored = {}
    except (OSError, ValueError):
        stored = {}
    out = {}
    for view in VIEW_PREVIEW_VIEWS:
        for theme in VIEW_PREVIEW_THEMES:
            key = f"{view}-{theme}"
            img_path = _view_preview_path(name, view, theme)
            valid = False
            try:
                if os.path.isfile(img_path) and os.path.getsize(img_path) > 0:
                    with open(img_path, "rb") as f:
                        valid = f.read(8) == _PNG_SIG
            except OSError:
                valid = False
            if not valid:
                out[key] = {"available": False}
                continue
            entry = stored.get(key) if isinstance(stored.get(key), dict) else {}
            out[key] = {
                "available": True,
                "cache_version": int(os.path.getmtime(img_path)),
                "width": entry.get("width", VIEW_PREVIEW_W),
                "height": entry.get("height", VIEW_PREVIEW_H),
                "created_at": entry.get("created_at"),
                "schema_version": entry.get("schema_version"),
                "fingerprint": entry.get("fingerprint"),
                # Optional composition tag the capture frame sent (e.g. the 3D Spatial
                # portal's start-camera composition); lets the client invalidate ONE
                # kind of capture without bumping the schema for all of them.
                "composition": entry.get("composition"),
            }
    return out


# ---- Plinth (the home Showcase surface's assets) --------------------------
# backend/plinth.py builds, per dataset, the decal / point cloud / tray the
# home page's lit specimen is drawn from, into datasets/<name>/plinth/. A build
# is quick for a small 3D volume but takes many seconds for an atlas, so it runs
# off the request thread and the page polls GET /api/datasets/<name>/plinth.
#
# ONE worker, most-recently-requested first. The page asks for the specimen on
# screen and quietly for its carousel neighbours; the specimen on screen is the
# one it keeps polling, and every poll moves it back to the front, so what the
# visitor is looking at never waits behind a neighbour. One at a time also caps
# the cost at a single build's peak however fast someone browses.
#
# A failed build is remembered against the fingerprint it failed on, so a
# dataset the builder cannot describe is not rebuilt on every poll; editing
# the dataset (a new fingerprint) or waiting out the TTL retries it.
_PLINTH_LOCK = threading.Lock()
_PLINTH_WAKE = threading.Condition(_PLINTH_LOCK)
_PLINTH_WANTED: dict[str, float] = {}        # name -> last requested (monotonic)
_PLINTH_RUNNING: dict[str, dict] = {}        # name -> {"pct", "msg"}
_PLINTH_FAILED: dict[str, dict] = {}         # name -> {"fingerprint", "error", "at"}
_PLINTH_WORKER: list = []                    # the worker thread, once started
_PLINTH_RETRY_S = 600.0


def _plinth_worker(plinth_mod) -> None:
    while True:
        with _PLINTH_WAKE:
            while not _PLINTH_WANTED:
                _PLINTH_WAKE.wait()
            name = max(_PLINTH_WANTED, key=_PLINTH_WANTED.get)
            del _PLINTH_WANTED[name]
            _PLINTH_RUNNING[name] = {"pct": 0, "msg": "starting"}
        folder = os.path.join(DATASETS_DIR, name)

        def progress(pct, msg, _name=name):
            with _PLINTH_LOCK:
                job = _PLINTH_RUNNING.get(_name)
                if job is not None:
                    job["pct"] = max(job["pct"], min(99, int(pct)))
                    job["msg"] = str(msg)

        fp = None
        try:
            if os.path.isfile(os.path.join(folder, "meta.json")):
                st = plinth_mod.status(folder)
                fp = st["fingerprint"]
                # A request can queue a dataset another request's build had
                # already finished; checking again here is what makes that free.
                if not st["fresh"]:
                    plinth_mod.build(folder, progress=progress)
            with _PLINTH_LOCK:
                _PLINTH_FAILED.pop(name, None)
        except Exception as exc:                             # noqa: BLE001
            sys.stderr.write(f"[plinth] build failed for {name!r}:\n{traceback.format_exc()}")
            with _PLINTH_LOCK:
                _PLINTH_FAILED[name] = {"fingerprint": fp, "at": time.time(),
                                        "error": f"{type(exc).__name__}: {exc}"}
        finally:
            with _PLINTH_LOCK:
                _PLINTH_RUNNING.pop(name, None)


def _plinth_request(name: str, plinth_mod) -> tuple[dict, int]:
    """Status of one dataset's Plinth assets, queueing a build if they are
    missing or stale. Returns (payload, http status)."""
    folder = os.path.join(DATASETS_DIR, name)
    st = plinth_mod.status(folder)
    if st["fresh"]:
        side = st["sidecar"]
        return {"status": "ready", "version": plinth_mod.version_of(side),
                "base": f"/datasets/{name}/{plinth_mod.ASSET_DIR}/",
                "asset": side}, 200
    with _PLINTH_WAKE:
        job = _PLINTH_RUNNING.get(name)
        if job is not None:
            return {"status": "building", "pct": job["pct"], "msg": job["msg"]}, 202
        failed = _PLINTH_FAILED.get(name)
        if (failed and failed["fingerprint"] == st["fingerprint"]
                and time.time() - failed["at"] < _PLINTH_RETRY_S):
            return {"status": "error", "error": failed["error"]}, 200
        _PLINTH_WANTED[name] = time.monotonic()
        if not _PLINTH_WORKER:
            t = threading.Thread(target=_plinth_worker, args=(plinth_mod,),
                                 daemon=True, name="plinth-builder")
            _PLINTH_WORKER.append(t)
            t.start()
        _PLINTH_WAKE.notify_all()
        ahead = sum(1 for v in _PLINTH_WANTED.values() if v > _PLINTH_WANTED[name]) + len(_PLINTH_RUNNING)
    return {"status": "building", "pct": 0,
            "msg": "queued" if ahead else "starting"}, 202


def _entry_from_meta(name: str, meta: dict) -> dict:
    """The manifest entry for a converted dataset folder, built from its own
    meta.json with the fields conversion writes (convert.py step 11, atlas.py
    step 7)."""
    genes = meta.get("genes") or {}
    tx = meta.get("transcripts") or {}
    entry = {
        "name": name,
        "title": meta.get("title") or name,
        "n_cells": int(meta.get("n_cells") or 0),
        "n_genes": int(genes.get("n_genes") or 0),
        "spatial_mode": (meta.get("spatial") or {}).get("mode") or "2d",
        "n_sections": int(meta.get("n_sections") or len(meta.get("sections") or []) or 1),
        "has_obsm": bool(meta.get("obsm_matrices")),
        "has_embeddings": bool(meta.get("embeddings")),
        "has_modalities": bool(meta.get("modalities")),
        "n_modalities": len(meta.get("modalities") or []),
        "has_boundaries": bool(meta.get("boundaries")),
        "has_images": bool(meta.get("images")),
        "has_polygons": bool(meta.get("polygons")),
        "has_transcripts": bool(tx),
        "has_thumbnail": isinstance(meta.get("thumbnail"), dict),
    }
    if meta.get("atlas"):
        entry["atlas"] = True
    if tx.get("n_total") is not None:
        entry["n_transcripts"] = tx["n_total"]
    if isinstance(meta.get("thumbnail"), dict):
        entry["thumbnail_var"] = meta["thumbnail"].get("var")
    return entry


def _adopt_unlisted(data: dict) -> None:
    """Add to `data` (the parsed manifest) every converted dataset folder it
    does not name yet, e.g. one copied in from another install. Conversion
    writes the manifest, so without this such a folder would stay invisible
    however complete it was. The additions are written back, best effort, so a
    folder is read once."""
    listed = {e.get("name") for e in data.get("datasets", [])}
    added = []
    try:
        names = sorted(os.listdir(DATASETS_DIR))
    except OSError:
        return
    # An import writes its folder's meta.json some time before its manifest
    # entry (_claim_import): not a dataset to adopt yet.
    with _DATASET_BUSY_LOCK:
        importing = {n for n, c in _DATASET_BUSY.items() if c.get("what") == "convert"}
    for nm in names:
        if nm in listed or nm.startswith((".", "_")) or nm in importing:
            continue
        meta_path = os.path.join(DATASETS_DIR, nm, "meta.json")
        if not os.path.isfile(meta_path):
            continue
        try:
            with open(meta_path) as f:
                meta = json.load(f)
        except (OSError, ValueError):
            continue
        if isinstance(meta, dict):
            added.append(_entry_from_meta(nm, meta))
    if not added:
        return
    data["datasets"] = sorted(data.get("datasets", []) + added, key=lambda e: e["name"])
    path = os.path.join(DATASETS_DIR, "manifest.json")
    # Written under the manifest lock, into the manifest as it is THEN: a
    # rename, a delete or an import may have rewritten it since `data` was read
    # (without the lock, so a listing never waits on them), and a folder this
    # scan saw may have moved. Their changes stand; only what is still missing
    # and still there is added.
    with _MANIFEST_LOCK:
        try:
            current = json.load(open(path)) if os.path.exists(path) else {"datasets": []}
        except (OSError, ValueError):
            return
        have = {e.get("name") for e in current.get("datasets", [])}
        new = [e for e in added if e["name"] not in have
               and os.path.isfile(os.path.join(DATASETS_DIR, e["name"], "meta.json"))]
        current["datasets"] = sorted(current.get("datasets", []) + new, key=lambda e: e["name"])
        data.clear()
        data.update(current)
        if not new:
            return
        try:
            tmp = f"{path}.{uuid.uuid4().hex[:8]}.tmp"
            with open(tmp, "w") as f:
                json.dump(current, f, indent=1)
            os.replace(tmp, path)
        except OSError:
            pass                # read-only datasets: listed, just not remembered


def _manifest_has(name: str) -> bool:
    """Is `name` listed in datasets/manifest.json? (Independent of whether its
    folder still exists — see _handle_delete_dataset.)"""
    path = os.path.join(DATASETS_DIR, "manifest.json")
    if not os.path.exists(path):
        return False
    try:
        raw = json.load(open(path))
        return any(e.get("name") == name for e in raw.get("datasets", []))
    except Exception:
        return False


def _write_manifest(datasets_dict: dict[str, dict]) -> None:
    """Write the root datasets/manifest.json from a {name: entry} dict.

    Helper shared by the DELETE endpoint. convert.py manages its own manifest
    write — this helper exists so any other mutation in serve.py uses the same
    sorted/indented shape.
    """
    path = os.path.join(DATASETS_DIR, "manifest.json")
    payload = {"datasets": sorted(datasets_dict.values(), key=lambda e: e["name"])}
    _atomic_write_json(path, payload)


# Example datasets (backend/examples.py): the catalog, the download jobs and the
# record of the datasets they built, in one manager made on first use. A
# script's import claims its dataset's name like the wizard's (_claim_import).
_EXAMPLES = None
_EXAMPLES_GUARD = threading.Lock()


def _examples():
    global _EXAMPLES
    with _EXAMPLES_GUARD:
        if _EXAMPLES is None:
            from backend.examples import Examples
            _EXAMPLES = Examples(
                ROOT, datasets_dir=DATASETS_DIR, uploads_dir=UPLOADS_DIR,
                frontend_dir=FRONTEND_DIR, manifest_lock=_MANIFEST_LOCK,
                claim=lambda name, job: _claim_dataset(name, "convert", "it is being imported", job),
                release=_release_dataset)
        return _EXAMPLES


class AtlasHandler(http.server.SimpleHTTPRequestHandler):
    """Range-aware + tiny JSON API."""

    # ---- transport ---------------------------------------------------------
    # These three are ONE setting and must never be separated. Serving an image
    # pyramid means 60-100 small GETs per zoom step, and on HTTP/1.0 every one
    # of them pays a fresh TCP handshake.
    #
    # protocol_version alone is a TRAP: HTTP/1.1 without disable_nagle serves a
    # burst of tiles far more slowly than HTTP/1.0 (and with it, faster). That
    # is Nagle meeting delayed ACK: the handler writes headers and body as two
    # separate sends, Nagle holds the second waiting for an ACK of the first,
    # and the peer's delayed-ACK timer does not fire for 40 ms, so every request
    # stalls for about that long. disable_nagle_algorithm sets TCP_NODELAY and
    # the stall disappears.
    #
    # timeout is equally mandatory: ThreadingMixIn is thread-per-connection and
    # unbounded, so a keep-alive connection with no timeout parks an OS thread
    # on rfile.readline() for as long as the browser tab stays open.
    protocol_version = "HTTP/1.1"
    disable_nagle_algorithm = True
    timeout = 30

    # .webp has no mapping on this interpreter, so tiles would be served as
    # application/octet-stream and the browser would refuse to decode them.
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".webp": "image/webp",
    }

    def log_message(self, fmt, *args):
        # Less noisy than default
        sys.stderr.write(f"  {self.address_string()} - {fmt % args}\n")

    # ---- cross-origin policy ------------------------------------------------
    #
    # No response carries `Access-Control-Allow-Origin`, and no preflight is
    # answered. The viewer's own page loads everything same-origin and needs
    # neither. A wildcard header would let any page open in the user's browser
    # read their datasets off this server: it listens on loopback only, but
    # that browser runs on loopback too. Scripts, notebooks and curl are not
    # browser pages and are unaffected.
    #
    # The Assistant routes also refuse the request itself, because a page can
    # send what it cannot read. `POST /api/agent/send` runs arbitrary
    # commands on this machine as the user who started the server, and the
    # default session policy auto-approves Bash. With a wildcard CORS header and
    # a permissive preflight, ANY page the user happens to have open could
    #
    #     POST /api/agent/session   →  a session id
    #     POST /api/agent/send      →  arbitrary code execution
    #     GET  /api/agent/events    →  read the results back
    #
    # entirely from the victim's own browser. Binding to loopback does not
    # defend against this at all — the attacking page runs on the victim's
    # machine, so loopback is exactly where it can reach.
    #
    # The guard is the standard triple for a local-first server:
    #
    #   * `Host` must name loopback. This one is FIRST because the other two
    #     are worthless without it — see the DNS-rebinding note below.
    #   * `Sec-Fetch-Site` must be `same-origin` or `none`. Every current
    #     browser sends it and it cannot be set by page JavaScript, so it is the
    #     primary same-origin check. `none` covers the address bar and a
    #     bookmark.
    #   * `Origin`, when present, must equal this server's own origin. This is
    #     the fallback for a browser too old to send Sec-Fetch-Site; a
    #     cross-origin POST always carries `Origin`.
    #
    # DNS REBINDING, and why the Host check is not decoration. A guard that
    # compares `Origin` against the `Host` header and stops there is not
    # enough. `Host` is written by the client, so that comparison is
    # self-referential and an attacker only has to make both agree:
    #
    #     evil.example.com  →  attacker's IP        (page loads, JS starts)
    #     evil.example.com  →  127.0.0.1            (TTL expires, re-resolves)
    #     fetch("http://evil.example.com:8090/api/agent/send")
    #         Host: evil.example.com:8090
    #         Origin: http://evil.example.com:8090   ← equal, so it passes
    #         Sec-Fetch-Site: same-origin            ← the page IS that origin
    #
    # Every such check agrees and the request is arbitrary code execution, with
    # nothing but these three headers. Pinning `Host` to loopback closes it,
    # because the browser writes `Host` from the URL and the only way to get
    # `127.0.0.1` in there is to actually be on `127.0.0.1` — which is
    # same-origin by construction.
    #
    # The cost is that reaching the Assistant through a hostname-rewriting proxy
    # (a Codespaces-style forwarded URL) is refused. That is the intended
    # answer, and the same answer the loopback bind already gives: this feature
    # is a shell, and it is not for a machine you reach over a network. Port
    # FORWARDING — ssh -L, VS Code's — is unaffected, because it keeps
    # `localhost` in the URL and therefore in `Host`.
    #
    # A non-browser client (curl, a script, a test) sends no Origin and no
    # Sec-Fetch-Site and is allowed through — it was never subject to the
    # same-origin policy in the first place, so refusing it would buy nothing.
    # It still has to be talking to loopback, and it got this far only as the
    # account that started the server (backend/connection_owner.py).
    #
    # And, as on every route, no `Access-Control-Allow-Origin` is emitted, so
    # even a request that slips past the checks yields a response the attacking
    # page cannot read.

    #: The only Host names an Assistant route answers on. Anything else is a
    #: request that reached loopback under another name, which is the shape of
    #: a rebinding attack and of nothing legitimate.
    AGENT_HOSTS = frozenset(("localhost", "127.0.0.1", "[::1]", "::1"))

    def handle_one_request(self):
        # Under HTTP/1.1 keep-alive ONE handler instance serves many requests on
        # the same socket, so any per-request flag has to be cleared here or it
        # leaks into the next one: a HEAD would suppress the body of the next GET.
        self._head_only = False
        self._dataset_uses = []           # see _use_dataset; do_POST releases them
        self._import_claims = []          # see _claim_import; likewise
        return super().handle_one_request()

    @staticmethod
    def _host_name(host: str) -> str:
        """The name half of a Host header, with any port removed.

        `[::1]:8090` has to be split on the bracket, not on the last colon, or
        an IPv6 literal loses its tail and never matches the allow list.
        """
        host = (host or "").strip()
        if host.startswith("["):
            end = host.find("]")
            return host[:end + 1] if end != -1 else host
        return host.rsplit(":", 1)[0] if ":" in host else host

    def _agent_route_allowed(self) -> bool:
        # Host first: the two checks below both compare against it, so a Host
        # this server does not answer on makes them meaningless. See the
        # rebinding walk-through above.
        host = self.headers.get("Host")
        if host is not None and self._host_name(host) not in self.AGENT_HOSTS:
            return False
        site = self.headers.get("Sec-Fetch-Site")
        if site and site not in ("same-origin", "none"):
            return False
        origin = self.headers.get("Origin")
        if origin:
            if origin not in (f"http://{host}", f"https://{host}"):
                return False
        return True

    # The upload wizard's file-reading routes. They accept a server-side
    # `h5ad_path` (the wizard's "server path" source) and answer with real
    # values from that file — introspection previews and, for
    # /api/wizard/adata_preview, a bounded head of any entry. Only the wizard's
    # own page calls them, always same-origin (relative URLs), so a request a
    # browser marks as coming from ANOTHER site is refused here. Like every
    # response, theirs carry no CORS header, so a page on another site can
    # neither send them a JSON POST (no preflight answer) nor read the reply.
    # Non-browser clients (no Sec-Fetch-Site / Origin) are unaffected. Unlike
    # the Assistant guard above, Host is not pinned to loopback.
    WIZARD_FILE_ROUTES = frozenset(("/api/introspect", "/api/introspect_batch",
                                    "/api/wizard/adata_preview", "/api/introspect_image",
                                    "/api/introspect_mask", "/api/introspect_table",
                                    "/api/atlas/preview_points"))

    # The community-tool routes that run, stop and re-check an INSTALLED tool.
    # Only the viewer's own page calls them, so they take the same guard as
    # the wizard's file routes: the code they run is code the person who
    # started this server chose to install, as with the viewer's built-in
    # analyses.
    TOOL_ROUTES = frozenset(("/api/plugins/run", "/api/plugins/cancel",
                             "/api/plugins/validate"))
    # The routes that change which tools are on this machine. A tool is
    # arbitrary code and an install runs its gates, so these are code
    # execution, like the Assistant, and take its rule: Host must name loopback
    # (the DNS-rebinding walk-through above). They also need the connection to
    # come from this computer, a second check behind the loopback bind.
    TOOL_INSTALL_ROUTES = frozenset(("/api/plugins/install/check", "/api/plugins/install",
                                     "/api/plugins/uninstall"))
    # Closing PointillViz stops this server for every tab, so it takes the
    # install routes' rule: Host must name loopback, the connection must come
    # from this computer, and a page on another site is refused.
    APP_CONTROL_ROUTES = frozenset(("/api/shutdown",))
    # The routes that show the computer's file dialog and close it. The dialog
    # appears on the screen of the computer that runs this server, so they take
    # the same rule: Host must name loopback, the connection must come from
    # this computer, and a page on another site is refused.
    FILE_DIALOG_ROUTES = frozenset(("/api/file_dialog", "/api/file_dialog/cancel"))
    # The routes that start and stop an example's download. A download fetches
    # gigabytes and writes a dataset, so they take the dataset-write routes'
    # rule (_DATASET_WRITE_RE): Host must name loopback, and a page on another
    # site is refused. The archive's URL comes from the catalog, never from the
    # request.
    EXAMPLE_ROUTES = frozenset(("/api/examples/download", "/api/examples/cancel"))

    def _from_this_computer(self) -> bool:
        """The connection comes from a loopback address."""
        try:
            addr = ipaddress.ip_address(self.client_address[0])
        except ValueError:
            return False
        return (getattr(addr, "ipv4_mapped", None) or addr).is_loopback

    def _wizard_route_allowed(self) -> bool:
        site = self.headers.get("Sec-Fetch-Site")
        if site and site not in ("same-origin", "none"):
            return False
        origin = self.headers.get("Origin")
        host = self.headers.get("Host")
        if origin and origin not in (f"http://{host}", f"https://{host}"):
            return False
        return True

    def _guard_wizard_route(self, path: str) -> bool:
        """True if the request may proceed. Sends the refusal itself if not."""
        if (path in self.TOOL_INSTALL_ROUTES or path in self.APP_CONTROL_ROUTES
                or path in self.FILE_DIALOG_ROUTES):
            if self._agent_route_allowed() and self._from_this_computer():
                return True
            if path in self.FILE_DIALOG_ROUTES:
                message = ("The file dialog opens only on this computer, from PointillViz at "
                           f"http://localhost:{self.server.server_address[1]}.")
            elif path in self.APP_CONTROL_ROUTES:
                message = ("PointillViz can be closed only on this computer, from "
                           f"http://localhost:{self.server.server_address[1]}.")
            else:
                message = ("Tools can be installed and removed only on this computer, from "
                           f"PointillViz at http://localhost:{self.server.server_address[1]}.")
        elif _DATASET_WRITE_RE.match(path) or path in self.EXAMPLE_ROUTES:
            if self._agent_route_allowed():
                return True
            message = ("This route answers only requests from the PointillViz page itself, at "
                       f"http://localhost:{self.server.server_address[1]}.")
        elif path in self.WIZARD_FILE_ROUTES or path in self.TOOL_ROUTES:
            if self._wizard_route_allowed():
                return True
            message = "This route answers only requests from the PointillViz page itself."
        else:
            return True
        sys.stderr.write(
            f"  refused request to {path} from {self.client_address[0]} "
            f"Host={self.headers.get('Host')!r} "
            f"Origin={self.headers.get('Origin')!r} "
            f"Sec-Fetch-Site={self.headers.get('Sec-Fetch-Site')!r}\n")
        self._json({"error": message}, status=403)
        return False

    def _guard_agent_route(self, path: str) -> bool:
        """True if the request may proceed. Sends the refusal itself if not."""
        if not path.startswith("/api/agent/"):
            return True
        if self._agent_route_allowed():
            return True
        sys.stderr.write(
            f"  refused cross-origin Assistant request to {path} "
            f"from Host={self.headers.get('Host')!r} "
            f"Origin={self.headers.get('Origin')!r} "
            f"Sec-Fetch-Site={self.headers.get('Sec-Fetch-Site')!r}\n")
        self._json({"error": "The Assistant API answers only same-origin "
                             "requests, and only on localhost. Open "
                             "PointillViz at http://localhost:<port> in this "
                             "browser and use its Assistant panel."}, status=403)
        return False

    # ---- routing -----------------------------------------------------------

    def do_GET(self):
        # Strip query string before any path matching / filesystem ops
        path = self.path.split("?", 1)[0]
        if not self._guard_agent_route(path):
            return
        if path == "/" or path == "/index.html":
            return self._serve_file(os.path.join(FRONTEND_DIR, "index.html"),
                                    ctype="text/html", no_store=True)
        if path == "/api/datasets":
            return self._json(self._list_datasets())
        if path == "/api/atlas/job":
            return self._handle_atlas_job()
        if path == "/api/atlas/browse":
            return self._handle_atlas_browse()
        if path == "/api/browse":
            return self._handle_browse()
        if path == "/api/file_dialog":
            return self._handle_file_dialog_status()
        if path == "/api/file_dialog/result":
            return self._handle_file_dialog_result()
        if path == "/api/qc/job":
            return self._handle_qc_job()
        if path == "/api/attach/job":
            return self._handle_attach_job()
        if path == "/api/communities/job":
            return self._handle_communities_job()
        if path == "/api/examples":
            return self._handle_examples_list()
        if path == "/api/examples/job":
            return self._handle_examples_job()
        if path == "/api/plugins":
            return self._handle_plugins_list()
        if path == "/api/plugins/source":
            return self._handle_plugin_source()
        if path == "/api/plugins/preview":
            return self._handle_plugin_preview()
        if path == "/api/plugins/system":
            return self._handle_plugins_system()
        if path == "/api/plugins/store":
            return self._handle_plugin_store()
        if path in ("/api/pathways/search", "/api/pathways/genes", "/api/pathways/aliases"):
            return self._handle_pathways(path.rsplit("/", 1)[1])
        if path == "/api/plugins/store/readme":
            return self._handle_plugin_store_readme()
        if path == "/api/plugins/store/preview":
            return self._handle_plugin_store_preview()
        if path == "/api/plugins/jobs":
            return self._handle_plugin_job()
        if path == "/api/agent/status":
            return self._handle_agent_status()
        if path == "/api/agent/login":
            return self._handle_agent_login_state()
        if path == "/api/agent/models":
            return self._handle_agent_models()
        if path == "/api/agent/events":
            return self._handle_agent_events()
        if path == "/api/agent/notebooks":
            return self._json(self._agent().list_notebooks())
        if path.startswith("/api/agent/artifact/"):
            return self._handle_agent_artifact(path)
        # GET /api/datasets/<name>/view-previews — Choose-a-View capture status.
        # These three only read, so a renamed dataset's old name is resolved
        # (_alias) without counting a use.
        m = re.match(r"^/api/datasets/([^/]+)/view-previews$", path)
        if m:
            return self._handle_view_preview_status(_alias(m.group(1)))
        # GET /api/datasets/<name>/plinth — the home Showcase's assets.
        m = re.match(r"^/api/datasets/([^/]+)/plinth$", path)
        if m:
            return self._handle_plinth(_alias(m.group(1)))
        # GET /api/datasets/<name>/layers — what post-hoc layers it has and takes.
        m = re.match(r"^/api/datasets/([^/]+)/layers$", path)
        if m:
            return self._handle_dataset_layers(_alias(m.group(1)))
        # GET /api/datasets/<name>/exports — the Export sheet's folders.
        m = re.match(r"^/api/datasets/([^/]+)/exports$", path)
        if m:
            return self._handle_export_folders_get(_alias(m.group(1)))
        # GET /api/datasets/<name>/exports/build?job=… — a build's progress.
        m = re.match(r"^/api/datasets/([^/]+)/exports/build$", path)
        if m:
            return self._handle_export_build_status(_alias(m.group(1)))
        # GET /api/datasets/<name>/exports/files — the bundles written so far.
        m = re.match(r"^/api/datasets/([^/]+)/exports/files$", path)
        if m:
            return self._handle_export_files(_alias(m.group(1)))
        if path.startswith("/datasets/"):
            return self._serve_dataset_file(path)
        if path.startswith("/static/"):
            return self._serve_under_frontend(path[len("/static/"):])
        # anything else under frontend dir
        return self._serve_under_frontend(path)

    def _serve_under_frontend(self, rel: str):
        """Serve one file from FRONTEND_DIR, or 404. Never from outside it.

        BOTH static branches go through here. A bare
        `os.path.join(FRONTEND_DIR, rel)` with no normalisation would let
        `GET /../backend/agent.py` serve the backend source and
        `GET /../runs/<id>/figs.py` serve an Assistant session's scratch
        directory — every script it wrote and every figure it produced — with
        no session id and without passing `_guard_agent_route`, defeating
        `artifact_path`'s realpath containment by simply not going through it.

        `realpath`, not `normpath`, and both sides resolved: `normpath` is
        string arithmetic and a symlink under the frontend directory would walk
        straight out of it — the same trap `backend.agent.contained` documents
        on the write side. The trailing separator matters too: without it
        `/frontend-secrets` passes a `startswith('/frontend')` test.
        """
        root = os.path.realpath(FRONTEND_DIR)
        full = os.path.realpath(os.path.join(root, rel.lstrip("/")))
        if full != root and not full.startswith(root + os.sep):
            return self.send_error(403)
        if not os.path.isfile(full):
            return self.send_error(404)
        return self._serve_file(full)

    # True for the duration of a HEAD. Every body write in this class consults
    # it. With HTTP/1.1 keep-alive, a HEAD that declares Content-Length AND
    # sends the body desynchronises the connection — the next request on the
    # socket is read as part of this body.
    _head_only = False

    def do_HEAD(self):
        # Inherit from do_GET so static and dataset routing both work for HEAD.
        self._head_only = True
        try:
            return self.do_GET()
        finally:
            self._head_only = False

    def do_POST(self):
        try:
            path = self.path.split("?", 1)[0]
            if not self._guard_agent_route(path):
                return
            if not self._guard_wizard_route(path):
                return
            if path == "/api/shutdown":
                return self._handle_shutdown()
            if path == "/api/file_dialog":
                return self._handle_file_dialog_open()
            if path == "/api/file_dialog/cancel":
                return self._handle_file_dialog_cancel()
            if path == "/api/introspect":
                return self._handle_introspect()
            if path == "/api/validate_colors":
                return self._handle_validate_colors()
            if path == "/api/validate_hierarchy":
                return self._handle_validate_hierarchy()
            if path == "/api/introspect_batch":
                return self._handle_introspect_batch()
            if path == "/api/introspect_table":
                return self._handle_introspect_table()
            if path == "/api/introspect_image":
                return self._handle_introspect_image()
            if path == "/api/introspect_mask":
                return self._handle_introspect_mask()
            if path == "/api/convert":
                return self._handle_convert()
            if path == "/api/atlas/scan":
                return self._handle_atlas_scan()
            if path == "/api/atlas/build":
                return self._handle_atlas_build()
            if path == "/api/atlas/preview_points":
                return self._handle_atlas_preview_points()
            if path == "/api/qc/compute":
                return self._handle_qc_compute()
            # POST /api/examples/download and …/cancel. Their guard is
            # _guard_wizard_route's (EXAMPLE_ROUTES), above.
            if path == "/api/examples/download":
                return self._handle_examples_download()
            if path == "/api/examples/cancel":
                return self._handle_examples_cancel()
            # POST /api/attach/cancel — stop a post-hoc layer job. Its guard is
            # _guard_wizard_route's (_DATASET_WRITE_RE), above.
            if path == "/api/attach/cancel":
                return self._handle_attach_cancel()
            if path == "/api/qc/adata_structure":
                return self._handle_adata_structure()
            if path == "/api/qc/adata_preview":
                return self._handle_adata_preview()
            if path == "/api/wizard/adata_preview":
                return self._handle_wizard_adata_preview()
            if path == "/api/qc/adata_stats":
                return self._handle_adata_stats()
            if path == "/api/region_summary":
                return self._handle_region_summary()
            if path == "/api/region_compare":
                return self._handle_region_compare()
            if path == "/api/colocalize":
                return self._handle_colocalize()
            if path == "/api/colocalize_ladder":
                return self._handle_colocalize_ladder()
            if path == "/api/diffexp":
                return self._handle_diffexp()
            if path == "/api/diffexp_values":
                return self._handle_diffexp_values()
            if path == "/api/diffexp_totals":
                return self._handle_diffexp_totals()
            if path == "/api/communities":
                return self._handle_communities()
            if path == "/api/community_diffexp":
                return self._handle_community_diffexp()
            if path == "/api/community_diffexp_values":
                return self._handle_community_diffexp_values()
            if path == "/api/moran":
                return self._handle_moran()
            if path == "/api/expression/norm":
                return self._handle_expression_norm()
            if path == "/api/niche_counts":
                return self._handle_niche_counts()
            if path.startswith("/api/multiomics/"):
                return self._handle_multiomics(path[len("/api/multiomics/"):])
            if path == "/api/lr_pairs":
                return self._handle_lr_pairs()
            if path == "/api/lr_score":
                return self._handle_lr_score()
            if path == "/api/annotation_match":
                return self._handle_annotation_match()
            if path == "/api/similar_genes":
                return self._handle_similar_genes()
            if path == "/api/similar_genes_overlap":
                return self._handle_similar_genes_overlap()
            if path == "/api/colocalization_limits":
                return self._handle_colocalization_limits()
            if path == "/api/surface_depth":
                return self._handle_surface_depth()
            if path == "/api/neighborhood":
                return self._handle_neighborhood()
            if path == "/api/plugins/run":
                return self._handle_plugin_run()
            if path == "/api/plugins/cancel":
                return self._handle_plugin_cancel()
            if path == "/api/plugins/install/check":
                return self._handle_plugin_install_check()
            if path == "/api/plugins/install":
                return self._handle_plugin_install()
            if path == "/api/plugins/uninstall":
                return self._handle_plugin_uninstall()
            if path == "/api/plugins/validate":
                return self._handle_plugin_validate()
            if path == "/api/agent/internal/publish":
                return self._handle_internal_publish()
            if path == "/api/agent/internal/run_plugin":
                return self._handle_internal_run_plugin()
            if path == "/api/agent/internal/viewer_action":
                return self._handle_internal_viewer_action()
            # POST /api/agent/sessions/<id>/screenshot — an explicit "attach
            # current view" capture (raw PNG body, like the dataset thumbnail
            # upload below). Matched before the generic /api/agent/ catch-all
            # for the same reason internal/publish and internal/run_plugin are.
            m = re.match(r"^/api/agent/sessions/([0-9a-f]{12})/screenshot$", path)
            if m:
                return self._handle_agent_screenshot_upload(m.group(1))
            if path.startswith("/api/agent/"):
                return self._handle_agent_post(path[len("/api/agent/"):])
            # The routes below write into the dataset their path names, so each
            # counts as a use of it while it runs (_use_dataset).
            # POST /api/datasets/<name>/meta_patch
            m = re.match(r"^/api/datasets/([^/]+)/meta_patch$", path)
            if m:
                return self._handle_meta_patch(self._use_dataset(m.group(1)))
            # POST /api/datasets/<name>/attach and …/inspect_boundaries — post-hoc
            # layers. Their guard is _guard_wizard_route's, above.
            m = re.match(r"^/api/datasets/([^/]+)/attach$", path)
            if m:
                return self._handle_attach(self._use_dataset(m.group(1)))
            m = re.match(r"^/api/datasets/([^/]+)/inspect_boundaries$", path)
            if m:
                return self._handle_inspect_boundaries(self._use_dataset(m.group(1)))
            # Export folders (backend/export_folders.py): the document, one
            # asset (raw body), and the explicit asset sweep.
            m = re.match(r"^/api/datasets/([^/]+)/exports$", path)
            if m:
                return self._handle_export_folders_save(self._use_dataset(m.group(1)))
            m = re.match(r"^/api/datasets/([^/]+)/exports/assets/([^/]+)$", path)
            if m:
                return self._handle_export_asset_put(self._use_dataset(m.group(1)), m.group(2))
            m = re.match(r"^/api/datasets/([^/]+)/exports/gc$", path)
            if m:
                return self._handle_export_assets_gc(self._use_dataset(m.group(1)))
            m = re.match(r"^/api/datasets/([^/]+)/exports/save$", path)
            if m:
                return self._handle_export_save(self._use_dataset(m.group(1)))
            m = re.match(r"^/api/datasets/([^/]+)/exports/build$", path)
            if m:
                return self._handle_export_build_start(self._use_dataset(m.group(1)))
            m = re.match(r"^/api/datasets/([^/]+)/exports/build/cancel$", path)
            if m:
                return self._handle_export_build_cancel(self._use_dataset(m.group(1)))
            m = re.match(r"^/api/datasets/([^/]+)/exports/estimate$", path)
            if m:
                return self._handle_export_estimate(self._use_dataset(m.group(1)))
            m = re.match(r"^/api/datasets/([^/]+)/exports/plan$", path)
            if m:
                return self._handle_export_plan(self._use_dataset(m.group(1)))
            # POST /api/datasets/<name>/thumbnail  (raw PNG body) — replace the
            # preview with a real Spatial Viewer capture.
            m = re.match(r"^/api/datasets/([^/]+)/thumbnail$", path)
            if m:
                return self._handle_thumbnail_upload(self._use_dataset(m.group(1)))
            # POST /api/datasets/<name>/view-previews/<view>/<theme> (raw PNG
            # body) — store one Choose-a-View full-screen capture. Entirely
            # separate from the thumbnail route above; never touches it.
            m = re.match(r"^/api/datasets/([^/]+)/view-previews/([^/]+)/([^/]+)$", path)
            if m:
                return self._handle_view_preview_upload(self._use_dataset(m.group(1)),
                                                        m.group(2), m.group(3))
            # POST /api/datasets/<name>/rename {title}: the name as it is, never
            # an alias. Its guard is _guard_wizard_route's, above.
            m = re.match(r"^/api/datasets/([^/]+)/rename$", path)
            if m:
                return self._handle_rename_dataset(m.group(1))
            return self.send_error(404)
        except _DatasetBusy as exc:
            return self._json(_busy_error(exc.held), 409)
        except fileroot.OutsideRoot as exc:
            return self._json({"error": str(exc), "code": "outside_root"}, 403)
        except Exception as exc:
            tb = traceback.format_exc()
            sys.stderr.write(tb)
            self._json({"error": str(exc), "trace": tb}, status=500)
        finally:
            self._end_dataset_uses()

    def do_DELETE(self):
        try:
            path = self.path.split("?", 1)[0]
            if not self._guard_agent_route(path):
                return
            m = re.match(r"^/api/datasets/([^/]+)$", path)
            if m:
                # Deleting a dataset takes the dataset-write routes' rule (see
                # _DATASET_WRITE_RE): a rebinding page passes a preflight-free
                # check, so the missing CORS answer alone does not stop it.
                if not self._agent_route_allowed():
                    sys.stderr.write(
                        f"  refused DELETE {path} Host={self.headers.get('Host')!r} "
                        f"Origin={self.headers.get('Origin')!r} "
                        f"Sec-Fetch-Site={self.headers.get('Sec-Fetch-Site')!r}\n")
                    return self._json({"error": "Datasets can be deleted only from the PointillViz "
                                                f"page itself, at http://localhost:"
                                                f"{self.server.server_address[1]}."}, 403)
                return self._handle_delete_dataset(m.group(1))
            m = re.match(r"^/api/datasets/([^/]+)/exports/assets/([^/]+)$", path)
            if m:
                # An export asset is a file in the dataset's folder: the
                # dataset-write rule, as for deleting the dataset above.
                if not self._agent_route_allowed():
                    return self._json({"error": "Export files can be deleted only from the PointillViz "
                                                f"page itself, at http://localhost:"
                                                f"{self.server.server_address[1]}."}, 403)
                return self._handle_export_asset_delete(_alias(m.group(1)), m.group(2))
            return self.send_error(404)
        except Exception as exc:
            tb = traceback.format_exc()
            sys.stderr.write(tb)
            self._json({"error": str(exc), "trace": tb}, status=500)

    def do_OPTIONS(self):
        # A CORS preflight is never answered. The viewer's own page never sends
        # one, since its requests are same-origin; answering it is what would
        # let another site's page send a JSON POST here at all. A 403 with no
        # Allow-* headers fails the preflight, and the browser drops the request
        # before it is ever dispatched. See the cross-origin policy above.
        path = self.path.split("?", 1)[0]
        if path.startswith("/api/agent/"):
            return self._json({"error": "The Assistant API is same-origin only."},
                              status=403)
        return self._json({"error": "This route answers only requests from the PointillViz page itself."},
                          status=403)

    # ---- API handlers ------------------------------------------------------

    def _handle_shutdown(self):
        """POST /api/shutdown → {ok: true}, then this server stops.

        The Close button on the home page. It ends the server the way Ctrl+C in
        its terminal does: serve_forever() returns, main() prints a line, and
        the process exits, so `pixi run serve` hands the terminal back.
        _guard_wizard_route has already refused anything but the PointillViz
        page on this computer. The answer goes out first, and the connection
        closes with it; the stop runs on its own thread, because shutdown()
        waits for the serving loop and must not be called from inside it.
        Post-hoc layer jobs are stopped before the server (_stop_attach_jobs),
        which keeps answering their polls meanwhile.
        """
        self.close_connection = True
        self._json({"ok": True})
        self.server.closed_from_app = True

        def close():
            _stop_attach_jobs()
            self.server.shutdown()
        threading.Thread(target=close, name="pv-close-app", daemon=True).start()

    # ---- The computer's file dialog (backend/filedialog.py) -----------------
    # The wizard's Choose buttons. The dialog shows on this computer's screen
    # and answers with absolute paths, which the import then reads in place,
    # as it reads a typed path.

    def _file_dialog_allowed(self) -> bool:
        return self._agent_route_allowed() and self._from_this_computer()

    def _file_dialog_refusal(self) -> str:
        """Return an empty string when the native dialog is available."""
        from backend import filedialog
        if fileroot.root() is not None:
            # The dialog cannot be held inside the root; the in-page browser can.
            return f"Files are chosen inside {fileroot.root()} only, in PointillViz's own browser."
        ok, reason = filedialog.available()
        return "" if ok else reason

    def _handle_file_dialog_status(self):
        """Report whether this page can use the native file dialog."""
        reason = self._file_dialog_refusal()
        ok = not reason
        if ok and not self._file_dialog_allowed():
            ok, reason = False, "The file dialog opens only on the computer that runs PointillViz."
        return self._json({"available": ok, "reason": reason})

    def _handle_file_dialog_open(self):
        """POST /api/file_dialog {kind, multiple?} → {id}, at once. The dialog
        stays open until it is closed; /api/file_dialog/result?id=… answers
        with the paths then. A dialog already open is closed first.
        _guard_wizard_route has already refused anything but the PointillViz
        page on this computer."""
        from backend import filedialog
        body = self._read_json()
        if not isinstance(body, dict):
            return self._json({"error": "The body must be a JSON object."}, 400)
        kind = body.get("kind")
        if kind not in filedialog.KINDS:
            return self._json({"error": f"kind must be one of: {', '.join(sorted(filedialog.KINDS))}."}, 400)
        reason = self._file_dialog_refusal()
        if reason:
            return self._json({"error": reason, "code": "no_file_dialog"}, 503)
        try:
            did = filedialog.start(kind, bool(body.get("multiple")), cwd=ROOT)
        except OSError as e:
            return self._json({"error": f"The file dialog could not start: {e}", "code": "no_file_dialog"}, 503)
        return self._json({"id": did})

    def _handle_file_dialog_result(self):
        """GET /api/file_dialog/result?id=…&wait=s → filedialog.result(id, wait).
        While the dialog is open the answer waits up to `wait` seconds (at most
        25) for it to close, so the page asks again every few seconds rather
        than many times a second. Paths are for the PointillViz page on this
        computer alone."""
        from urllib.parse import parse_qs, urlparse

        from backend import filedialog
        if not self._file_dialog_allowed():
            return self._json({"error": "The file dialog answers only PointillViz on this computer."}, 403)
        q = parse_qs(urlparse(self.path).query)
        try:
            did = int((q.get("id") or [""])[0])
            wait = float((q.get("wait") or ["0"])[0])
        except ValueError:
            return self._json({"error": "id must be a whole number, wait a number of seconds."}, 400)
        wait = min(wait, 25.0) if wait > 0 else 0.0
        return self._json(filedialog.result(did, wait))

    def _handle_file_dialog_cancel(self):
        """POST /api/file_dialog/cancel {id?} → {closed}: the open dialog (that
        one, when `id` is given) is closed, and its result reads cancelled."""
        from backend import filedialog
        body = self._read_json()
        did = body.get("id") if isinstance(body, dict) else None
        if did is not None and (isinstance(did, bool) or not isinstance(did, int)):
            return self._json({"error": "id must be a whole number."}, 400)
        return self._json({"closed": filedialog.cancel(did)})

    def _handle_introspect(self):
        body = self._read_json()
        if body is None:
            return self._json({"error": "malformed JSON body"}, 400)
        raw = body.get("h5ad_path")
        if raw:
            fileroot.check(os.path.abspath(str(raw)))
        if raw and os.path.isdir(os.path.abspath(str(raw))):
            # A folder: a SpatialData store, whose table the wizard then reads through
            # the .h5ad this reply names (backend/spatialstore.py).
            from backend import spatialstore
            try:
                result = spatialstore.introspect_store(
                    os.path.abspath(str(raw)), table=body.get("table") or None,
                    coordinate_system=body.get("coordinate_system") or None)
                store = result["spatialdata"]
                self.server.preview_tables.remember(store["path"], store["h5ad_path"])
                return self._json(result)
            except spatialstore.StoreError as exc:
                return self._json({"error": str(exc)}, 400)
        h5ad_path = self._resolve_h5ad_path(body)
        from backend.introspect import introspect
        return self._json(introspect(h5ad_path))

    def _handle_validate_colors(self):
        """
        Validate `category column -> colour column` pairings BEFORE conversion.

        Body: {h5ad_path, pairs: [{"category": str, "color": str}]}
        Reply: {"results": [{category, color, n_categories, n_predefined,
                             n_fallback, n_conflicts, n_invalid_values,
                             conflict_labels: [...]}]}

        Reads only .obs — never the expression matrix — so the wizard can show
        a real validation summary without paying for a full conversion.
        """
        body = self._read_json()
        if body is None:
            return self._json({"error": "malformed JSON body"}, 400)
        h5ad_path = self._resolve_h5ad_path(body, preview=True)
        pairs = body.get("pairs") or []
        import anndata as ad

        from backend.convert import validate_category_colors

        a = ad.read_h5ad(h5ad_path, backed="r")
        obs = a.obs
        results = []
        for p in pairs:
            cat_col, color_col = p.get("category"), p.get("color")
            if not cat_col or not color_col:
                continue
            if cat_col not in obs.columns or color_col not in obs.columns:
                results.append({"category": cat_col, "color": color_col,
                                "error": "column not found"})
                continue
            rep = validate_category_colors(obs[cat_col], obs[color_col])
            n_cats = len(rep["mapping"]) + len(rep["conflicts"]) + len(rep["missing"])
            results.append({
                "category": cat_col, "color": color_col,
                "n_categories": n_cats,
                "n_predefined": len(rep["mapping"]),
                "n_fallback": len(rep["missing"]),
                "n_conflicts": len(rep["conflicts"]),
                "n_invalid_values": rep["n_invalid_values"],
                # Capped: a pathological column should not return thousands of
                # labels into the wizard's summary panel.
                "conflict_labels": sorted(rep["conflicts"])[:25],
            })
        try:
            a.file.close()
        except Exception:
            pass
        return self._json({"results": results})

    def _handle_validate_hierarchy(self):
        """
        Check that a set of .obs columns nests coarse -> fine, BEFORE conversion.

        Body: {h5ad_path|h5ad_paths: [str], leaf?: str, columns: [str]}.
        `leaf` is the fixed finest level (the cell-type column); without it
        the finest of `columns` is the leaf (niches). `h5ad_paths` checks the
        union of several files — a multi-section import or an atlas.
        Reply: backend.hierarchy.resolve_hierarchy()'s verdict without the
        parent maps — {ok, chain, n_categories, n_cells, errors, links,
        too_fine?, shared, fix?, tree?}. A cell-type hierarchy (with `leaf`)
        can be repaired where a category sits under more than one parent:
        `shared` names those categories and `fix` says what splitting them or
        dropping their cells would do. A niche hierarchy has no repair, so
        they are `errors`. `links` says how each level sits under the one
        above it.

        `tree` is the tree a hierarchy that nests makes, in meta.hierarchies'
        shape plus the finest labels and their cells (tree_preview), for the
        wizard to draw; each repair in `fix` carries its own. Its size is
        bounded (hierarchy.TREE_MAX_LEAVES finest categories, the most
        common, and labels of bounded length), whatever the columns hold.

        Reads only .obs, like /api/validate_colors, so the wizard can say
        whether a hierarchy will be kept without paying for a conversion.
        """
        body = self._read_json()
        if body is None:
            return self._json({"error": "malformed JSON body"}, 400)
        columns = body.get("columns") or []
        if not isinstance(columns, list):
            return self._json({"error": "columns must be a list"}, 400)
        columns = [str(c) for c in columns]
        leaf = body.get("leaf") or None
        shared = "ask" if leaf else None

        from backend.hierarchy import resolve_hierarchy, resolve_hierarchy_files

        paths = body.get("h5ad_paths")
        if paths:
            if not isinstance(paths, list):
                return self._json({"error": "h5ad_paths must be a list"}, 400)
            paths = [self.server.preview_tables.check(os.path.abspath(str(p))) for p in paths]
            for p in paths:
                if not os.path.isfile(p):
                    raise FileNotFoundError(p)
            res = resolve_hierarchy_files(paths, columns, leaf=leaf, shared=shared, tree=True)
        else:
            import anndata as ad
            a = ad.read_h5ad(self._resolve_h5ad_path(body, preview=True), backed="r")
            try:
                res = resolve_hierarchy(a.obs, columns, leaf=leaf, shared=shared, tree=True)
            finally:
                try:
                    a.file.close()
                except Exception:
                    pass
        res.pop("parent_maps", None)
        return self._json(res)

    def _handle_introspect_batch(self):
        """Introspect N h5ad paths in series. Returns a list (same order) plus a
        summary indicating whether all share var_names and a suggested
        tissue-grouping (by longest common prefix of filenames)."""
        body = self._read_json()
        if body is None:
            return self._json({"error": "malformed JSON body"}, 400)
        paths = body.get("paths") or []
        from backend.introspect import introspect
        results = []
        var_sets = []
        for p in paths:
            abs_p = os.path.abspath(p)
            try:
                fileroot.check(abs_p)
            except fileroot.OutsideRoot as exc:
                results.append({"path": abs_p, "error": str(exc)})
                var_sets.append(None)
                continue
            if not os.path.isfile(abs_p):
                results.append({"path": abs_p, "error": "Not a file"})
                var_sets.append(None)
                continue
            try:
                desc = introspect(abs_p)
                results.append(desc)
                var_sets.append(set(desc.get("var") or []))
            except Exception as exc:
                results.append({"path": abs_p, "error": str(exc)})
                var_sets.append(None)
        # Common var_names across all successful introspects, and their union:
        # a multi-section import keeps the UNION (convert.py), so the wizard
        # reports both — each file's own panel size is in its result.
        valid_vars = [v for v in var_sets if v]
        common_vars = set.intersection(*valid_vars) if valid_vars else set()
        union_vars = set().union(*valid_vars) if valid_vars else set()
        common_share = len(common_vars) / max(1, max((len(v) for v in valid_vars), default=1))
        # Suggested tissue groups by longest common prefix in filenames
        bases = [os.path.splitext(os.path.basename(p))[0] for p in paths]
        # Heuristic: group by everything up to the first numeric run
        groups: dict[str, list[int]] = {}
        for i, b in enumerate(bases):
            m = re.match(r"^([A-Za-z_-]+?)(?:[_\-]?\d)", b)
            key = m.group(1) if m else b
            key = key.rstrip("_-")
            groups.setdefault(key, []).append(i)
        return self._json({
            "results": results,
            "common_vars_count": len(common_vars),
            "union_vars_count": len(union_vars),
            "common_vars_share": float(common_share),
            "suggested_groups": groups,
        })

    def _handle_introspect_table(self):
        """POST /api/introspect_table — describe a transcripts table.

        Body: {path, cell_extent?: {x: [lo, hi], y: [lo, hi]}}.
        `cell_extent` (the cells' coordinate range, e.g. from /api/introspect)
        lets the reply suggest a scale when the table is in other units.
        Reply: backend.transcripts.introspect_table(); 400 for a missing file
        or an extension other than .parquet / .csv / .csv.gz.
        """
        body = self._read_json()
        if body is None:
            return self._json({"error": "malformed JSON body"}, 400)
        from backend.transcripts import TranscriptsError, introspect_table
        try:
            path = self._resolve_table_path(body)
            ext = body.get("cell_extent")
            info = introspect_table(path, cell_extent=ext if isinstance(ext, dict) else None)
            from backend import spatialstore
            info["suggested"].update(spatialstore.points_suggestion(path))
            return self._json(info)
        except (FileNotFoundError, TranscriptsError) as exc:
            return self._json({"error": str(exc)}, 400)

    def _resolve_table_path(self, body: dict) -> str:
        """Absolute path of a side table named by `path`.

        Same policy as _resolve_h5ad_path: an existing file, inside the root
        folder when one is set (fileroot.check).
        """
        if body.get("path"):
            p = fileroot.check(os.path.abspath(str(body["path"])))
            # A folder of Parquet parts is one table: how a SpatialData store keeps points.
            if not (os.path.isfile(p) or (p.lower().endswith(".parquet") and os.path.isdir(p))):
                raise FileNotFoundError(f"not a file: {p}")
            return p
        raise FileNotFoundError("Provide 'path'")

    @staticmethod
    def _resolve_raster_path(raw) -> str:
        """Absolute path of an image or a label mask named by the wizard. An
        existing file, or a folder (an OME-Zarr): the policy of _resolve_table_path."""
        if not raw or not isinstance(raw, str):
            raise FileNotFoundError("Provide 'path'")
        p = fileroot.check(os.path.abspath(raw))
        if not os.path.exists(p):
            raise FileNotFoundError(f"no such file or folder: {p}")
        return p

    def _handle_introspect_image(self):
        """POST /api/introspect_image — describe an image file for the wizard.

        Body: {path, cell_extent?: {x: [lo, hi], y: [lo, hi]}, units?}. Reply:
        backend.imagefiles.inspect_image(); 400 for a missing file or one that
        cannot be read as an image.
        """
        body = self._read_json()
        if body is None:
            return self._json({"error": "malformed JSON body"}, 400)
        from backend.imagefiles import ImageFileError, inspect_image
        try:
            ext = body.get("cell_extent")
            return self._json(inspect_image(self._resolve_raster_path(body.get("path")),
                                            cell_extent=ext if isinstance(ext, dict) else None,
                                            units=body.get("units")))
        except fileroot.OutsideRoot:
            raise                        # do_POST's refusal: 403, outside_root
        except (FileNotFoundError, ImageFileError) as exc:
            return self._json({"error": str(exc)}, 400)
        except Exception as exc:
            return self._json({"error": f"{os.path.basename(str(body.get('path')))}: could not be "
                                        f"read ({type(exc).__name__}: {exc})"}, 400)

    def _handle_introspect_mask(self):
        """POST /api/introspect_mask — describe a label mask for the wizard.

        Body: {path, label_image?, h5ad_path, spatial_key?, units?,
        scale?, offset?, link?}. The .h5ad is what its labels are judged against;
        scale / offset / link are the user's own values, on a re-check. Reply:
        {masks: [backend.labelmasks.inspect_mask(), ...]}; 400, in one plain
        sentence, for anything that is no label mask.
        """
        body = self._read_json()
        if body is None:
            return self._json({"error": "malformed JSON body"}, 400)
        from backend.labelmasks import LabelMaskError, inspect_path, read_link_data
        try:
            path = self._resolve_raster_path(body.get("path"))
            data = None
            if body.get("h5ad_path"):
                data = read_link_data(self._resolve_h5ad_path(body, preview=True), body.get("spatial_key"))
            return self._json(inspect_path(
                path, label_image=body.get("label_image") or None, link=body.get("link") or None,
                scale=body.get("scale"), offset=body.get("offset"), data=data,
                units=body.get("units")))
        except (FileNotFoundError, LabelMaskError) as exc:
            return self._json({"error": str(exc)}, 400)

    def _handle_convert(self):
        """POST /api/convert → {status, result: convert()'s summary, warnings:
        [every 'WARN:' progress line, whitespace-collapsed]}."""
        body = self._read_json()
        if body is None:
            return self._json({"error": "malformed JSON body"}, 400)
        schema = body.get("schema") or body  # or a flat body: the schema itself
        # A SpatialData store: its layers become the inputs below, and its table an
        # .h5ad. From here on it is an import like any other (backend/spatialstore.py).
        store_h5ad = None
        if isinstance(schema, dict) and schema.get("spatialdata"):
            from backend import spatialstore
            sd_path = (schema["spatialdata"] or {}).get("path") \
                if isinstance(schema["spatialdata"], dict) else None
            if sd_path:
                fileroot.check(os.path.abspath(str(sd_path)))
            try:
                schema, store_h5ad = spatialstore.expand_schema(schema)
            except spatialstore.StoreError as exc:
                return self._json({"error": str(exc)}, 400)
        # Image files and label masks: refused up front, like the transcripts table
        # below, when one names nothing that exists.
        for key, what in (("image_files", "image file"), ("polygon_files", "polygon mask")):
            for ent in ((schema.get(key) or []) if isinstance(schema, dict) else []):
                try:
                    self._resolve_raster_path(ent if isinstance(ent, str) else (ent or {}).get("path"))
                except FileNotFoundError as exc:
                    return self._json({"error": f"{what}: {exc}"}, 400)
        # schema.transcripts names its table by path. Resolved here, and
        # refused up front (before a multi-minute ingest) when it names
        # nothing that exists.
        tx = schema.get("transcripts") if isinstance(schema, dict) else None
        if isinstance(tx, dict) and tx.get("path"):
            try:
                tx_path = self._resolve_table_path(tx)
            except FileNotFoundError as exc:
                return self._json({"error": f"transcripts: {exc}"}, 400)
            # The builder's own column check, run on the table's header now:
            # past this point a bad mapping is only a WARN in the log.
            try:
                from backend.transcripts import _resolve_columns, _schema_names, table_format
                _resolve_columns(_schema_names(tx_path, table_format(tx_path)), tx.get("columns"))
            except ImportError:
                pass                     # no pyarrow: the builder WARNs itself
            except Exception as exc:
                return self._json({"error": f"transcripts: {exc}"}, 400)
            schema = {**schema, "transcripts": {**tx, "path": tx_path}}
        from backend.convert import convert
        # A stage that fails (transcripts, a modality, an image …) is a WARN
        # progress line and the ingest carries on; collect those so the reply
        # says so instead of only the server's stdout.
        warnings = []

        def progress(pct, msg):
            print(f"  [{int(pct):3d}%] {msg}", flush=True)
            if "WARN:" in str(msg):
                warnings.append(" ".join(str(msg).split()))

        # Multi-section: body may carry `h5ad_paths: [{path, section_id}, ...]`.
        multi = body.get("h5ad_paths")
        if multi:
            sections = []
            for s in multi:
                p = (s["path"] if isinstance(s, dict) else s)
                abs_p = fileroot.check(os.path.abspath(p))
                if not os.path.isfile(abs_p):
                    raise FileNotFoundError(abs_p)
                sec = {"path": abs_p, "section_id": s.get("section_id") if isinstance(s, dict) else None}
                sections.append(sec)
            result = convert(h5ad_paths=sections, schema=schema, out_root=ROOT,
                             progress=progress, unique_name=bool(body.get("unique_name")),
                             manifest_lock=_MANIFEST_LOCK, on_name=self._claim_import)
        else:
            h5ad_path = store_h5ad or self._resolve_h5ad_path(body)
            result = convert(h5ad_path=h5ad_path, schema=schema, out_root=ROOT,
                             progress=progress, unique_name=bool(body.get("unique_name")),
                             manifest_lock=_MANIFEST_LOCK, on_name=self._claim_import)
            if store_h5ad:
                spatialstore.release(store_h5ad)
        return self._json({"status": "ok", "result": _safe(result), "warnings": warnings})

    # ---- Atlas import (multi-section directory ingest) ----------------------

    @staticmethod
    def _resolve_atlas_dir(raw: str) -> str:
        """The absolute, existing directory `raw` names (`~` expanded,
        symlinks resolved), or raise. Any folder this computer's user can
        read (the server answers only its owner), inside the root folder when
        one is set (fileroot.check)."""
        if not raw or not isinstance(raw, str):
            raise ValueError("source_dir is required")
        real = fileroot.check(os.path.realpath(os.path.expanduser(raw)))
        if not os.path.isdir(real):
            raise FileNotFoundError(f"Not a directory: {raw}")
        return real

    def _handle_atlas_browse(self):
        """List folders and atlas sources with section counts."""
        return self._browse_reply("atlas")

    def _handle_browse(self):
        """List one server folder for the selected import type."""
        from urllib.parse import parse_qs, urlparse

        kind = (parse_qs(urlparse(self.path).query).get("kind") or ["h5ad"])[0]
        if kind not in ("h5ad", "store", "table"):
            return self._json({"error": "kind must be one of: h5ad, store, table"}, 400)
        return self._browse_reply(kind)

    def _browse_reply(self, kind: str):
        from urllib.parse import parse_qs, urlparse

        raw = (parse_qs(urlparse(self.path).query).get("path") or [""])[0]
        try:
            return self._json(fileroot.listing(raw, kind))
        except fileroot.OutsideRoot as exc:
            return self._json({"error": str(exc), "code": "outside_root",
                               "root": fileroot.root()}, 403)
        except (ValueError, OSError) as exc:
            return self._json({"error": str(exc)}, 400)

    def _resolve_atlas_source(self, raw: str) -> str:
        """One .h5ad file or SpatialData store inside an allowed root, or raise
        — the single-source counterpart of `_resolve_atlas_dir`."""
        from backend import spatialstore

        if not raw or not isinstance(raw, str):
            raise ValueError("source_file is required")
        real = os.path.realpath(os.path.expanduser(raw))
        self._resolve_atlas_dir(os.path.dirname(real))
        if os.path.isfile(real) and real.endswith(".h5ad"):
            return real
        if os.path.isdir(real) and spatialstore.is_store(real):
            return real
        raise ValueError(f"{os.path.basename(real)}: not an .h5ad file or a SpatialData store")

    def _handle_atlas_scan(self):
        """POST /api/atlas/scan → harmonization report. Either
        {source_dir, pattern?}: a folder of .h5ad files and SpatialData stores,
        one section each; or {source_file, split_obs?}: one file or store whose
        sections are the values of an .obs column (`split_obs` absent: the
        suggested column; null or "": the whole file as one section). Stores
        are read in {table?, coordinate_system?} when given.

        Metadata-only for files, so it stays fast enough to answer
        synchronously; only the build needs a job. A store's table is copied
        to an .h5ad once (backend/spatialstore.py).
        """
        body = self._read_json() or {}
        table = body.get("table") or None
        cs = body.get("coordinate_system") or None
        if table is not None and not isinstance(table, str) or \
                cs is not None and not isinstance(cs, str):
            return self._json({"error": "table and coordinate_system are names"}, 400)
        from backend import atlas, spatialstore
        try:
            if body.get("source_file"):
                src = self._resolve_atlas_source(body.get("source_file"))
                split = body.get("split_obs") if "split_obs" in body else None
                if split is not None and not isinstance(split, str):
                    return self._json({"error": "split_obs is a column name"}, 400)
                report = atlas.scan_source(src, split_obs=split, table=table,
                                           coordinate_system=cs)
            else:
                d = self._resolve_atlas_dir(body.get("source_dir"))
                # A store named as the folder is one source, not a folder of them.
                if spatialstore.is_store(d):
                    report = atlas.scan_source(d, split_obs=body.get("split_obs"),
                                               table=table, coordinate_system=cs)
                else:
                    report = atlas.scan_directory(d, body.get("pattern") or "*.h5ad",
                                                  table=table, coordinate_system=cs)
            for f in report["files"]:
                if f.get("store"):
                    self.server.preview_tables.remember(f["store"]["path"], f["path"])
        except (ValueError, OSError, spatialstore.StoreError) as exc:
            return self._json({"error": str(exc)}, 400)
        return self._json({"status": "ok", "report": _safe(report)})

    def _handle_atlas_preview_points(self):
        """POST /api/atlas/preview_points {schema, keys} → {points, sections}: a
        few points of each section of an import, for the picture its Convert
        step draws (atlas.preview_points). Files are checked as
        /api/atlas/build checks them; a store's section has no points. A
        picture only: anything that cannot be read leaves it out."""
        body = self._read_json() or {}
        schema, keys = body.get("schema"), body.get("keys")
        if not isinstance(schema, dict) or not isinstance(keys, list):
            return self._json({"error": "body is {schema, keys}"}, 400)
        files = []
        for f in schema.get("files") or []:
            if not isinstance(f, dict) or f.get("store") or not isinstance(f.get("path"), str):
                files.append({})
                continue
            split = f.get("split")
            if split is not None and not (isinstance(split, dict)
                                          and isinstance(split.get("obs"), str)
                                          and isinstance(split.get("value"), str)):
                return self._json({"error": f"{f.get('path')}: split is {{obs, value}}"}, 400)
            try:
                self._resolve_atlas_dir(os.path.dirname(fileroot.check(f["path"])))
            except Exception as exc:
                return self._json({"error": f"{f.get('path')}: {exc}"}, 400)
            files.append({"path": f["path"], **({"split": split} if split else {})})
        from backend.atlas import preview_points
        try:
            return self._json(preview_points(
                {"files": files, "spatial": schema.get("spatial") or {}}, keys))
        except Exception as exc:                            # noqa: BLE001
            sys.stderr.write(f"[atlas] preview points: {type(exc).__name__}: {exc}\n")
            return self._json({"points": {}, "sections": [None] * len(files)})

    def _handle_atlas_build(self):
        """POST /api/atlas/build {schema} → {job_id}. Progress via /api/atlas/job."""
        body = self._read_json() or {}
        schema = body.get("schema") or body
        if not schema.get("name"):
            return self._json({"error": "schema.name is required"}, 400)
        if fileroot.root() is not None and "_scan" in schema:
            return self._json({"error": "Supply an atlas source instead of a cached scan."}, 400)
        if schema.get("source_dir"):
            try:
                fileroot.check_pattern(schema.get("pattern", "*.h5ad"))
                schema["source_dir"] = self._resolve_atlas_dir(schema["source_dir"])
            except Exception as exc:
                return self._json({"error": str(exc)}, 400)
        if schema.get("source_file"):
            try:
                schema["source_file"] = self._resolve_atlas_source(schema["source_file"])
            except Exception as exc:
                return self._json({"error": str(exc)}, 400)
        # Explicit file lists must also stay inside an allowed root. A store's
        # entry is checked by the store: the build reads its table through a
        # copy it makes itself, never through a path sent here.
        for f in schema.get("files") or []:
            if not isinstance(f, dict):
                return self._json({"error": "files[] entries are objects"}, 400)
            split = f.get("split")
            if split is not None and not (isinstance(split, dict)
                                          and isinstance(split.get("obs"), str)
                                          and isinstance(split.get("value"), str)):
                return self._json({"error": f"{f.get('path')}: split is {{obs, value}}"}, 400)
            try:
                if f.get("store"):
                    st = f["store"]
                    if not isinstance(st, dict):
                        raise ValueError("store is {path, table, coordinate_system}")
                    st["path"] = self._resolve_atlas_source(st.get("path"))
                else:
                    self._resolve_atlas_dir(os.path.dirname(fileroot.check(f["path"])))
            except Exception as exc:
                return self._json({"error": f"{f.get('path')}: {exc}"}, 400)

        try:
            workers = int(body.get("workers") or 8)
        except (TypeError, ValueError):
            return self._json({"error": "workers must be a whole number"}, 400)

        # Its folder is claimed until the build ends, as an import's is
        # (_claim_import): refused now, before any work, when another change
        # holds the name. Nothing between this claim and the thread's start may
        # fail without releasing it (see the try around Thread.start below).
        from backend.convert import _dataset_name
        target = _dataset_name(schema.get("name") or "atlas")
        held = _claim_dataset(target, "convert", "it is being imported")
        if held is not None:
            return self._json(_busy_error(held), 409)

        job_id = uuid.uuid4().hex[:12]
        with _ATLAS_JOBS_LOCK:
            _ATLAS_JOBS[job_id] = {"status": "running", "pct": 0,
                                   "msg": "Starting", "log": [],
                                   "result": None, "error": None}

        def _named(name):
            if name != target:           # build_atlas names it by the same rule
                raise RuntimeError(f"the atlas was named {name!r}, not {target!r}")

        def _progress(pct, msg):
            with _ATLAS_JOBS_LOCK:
                job = _ATLAS_JOBS.get(job_id)
                if not job:
                    return
                job["pct"] = int(pct)
                job["msg"] = str(msg)
                job["log"].append(str(msg))
                # The log is a UI convenience, not a record — cap it so a
                # thousand-section import cannot grow unboundedly in memory.
                if len(job["log"]) > 400:
                    del job["log"][:100]

        def _run():
            from backend.atlas import build_atlas
            try:
                result = build_atlas(schema, ROOT, progress=_progress,
                                     max_workers=workers, manifest_lock=_MANIFEST_LOCK,
                                     on_name=_named)
                with _ATLAS_JOBS_LOCK:
                    _ATLAS_JOBS[job_id].update(
                        status="done", pct=100, result=_safe(result))
            except Exception as exc:
                tb = traceback.format_exc()
                sys.stderr.write(tb)
                with _ATLAS_JOBS_LOCK:
                    _ATLAS_JOBS[job_id].update(
                        status="error", error=f"{type(exc).__name__}: {exc}",
                        trace=tb)
            finally:
                _release_dataset(target)

        try:
            threading.Thread(target=_run, daemon=True).start()
        except BaseException:
            _release_dataset(target)          # no build will ever release it
            raise
        return self._json({"status": "ok", "job_id": job_id})

    def _handle_atlas_job(self):
        """GET /api/atlas/job?id=… → the job record."""
        from urllib.parse import parse_qs, urlparse

        q = parse_qs(urlparse(self.path).query)
        jid = (q.get("id") or [""])[0]
        with _ATLAS_JOBS_LOCK:
            job = _ATLAS_JOBS.get(jid)
            snapshot = dict(job) if job else None
        if snapshot is None:
            return self._json({"error": "unknown job id"}, 404)
        return self._json(snapshot)

    # ---- Example datasets (backend/examples.py) ------------------------------

    @staticmethod
    def _example_refusal(exc) -> dict:
        out = {"error": exc.message}
        if exc.reason:
            out["reason"] = exc.reason
        if exc.job is not None:
            out["job"] = exc.job
        return out

    def _handle_examples_list(self):
        """GET /api/examples → {status, categories, datasets: [the catalog's
        entry + state: available | downloading | converting | ready | error,
        job (the running job's id), dataset (the one it built, while its folder
        is there), image, downloadable, error (in the error state)]}; 500 when
        the catalog cannot be read."""
        from backend.examples import ExampleError
        try:
            return self._json(_examples().listing())
        except ExampleError as exc:
            return self._json(self._example_refusal(exc), exc.status)

    def _handle_examples_download(self):
        """POST /api/examples/download {slug} → {status, job, started}: the
        example's job, started now or already running. 400 without a slug, 404
        for one the catalog does not list, 409 {reason: "unpublished"} for an
        archive with no URL yet."""
        body = self._read_json()
        if not isinstance(body, dict):
            return self._json({"error": "malformed JSON body"}, 400)
        from backend.examples import ExampleError
        try:
            job, started = _examples().start(body.get("slug"))
        except ExampleError as exc:
            return self._json(self._example_refusal(exc), exc.status)
        return self._json({"status": "ok", "job": job, "started": started})

    def _handle_examples_job(self):
        """GET /api/examples/job?id=…[&brief=1] → {status, job: {id, slug, name,
        phase, bytes, total, fraction, speed, message, warnings,
        cancel_requested, has_describe, describe?, dataset?, result?, error?}};
        `brief` leaves out describe and result. 404 for an unknown id."""
        brief = self._query_value("brief").lower() in ("1", "true", "yes")
        snap = _examples().job(self._query_value("id"), brief=brief)
        if snap is None:
            return self._json({"error": "unknown job"}, 404)
        return self._json({"status": "ok", "job": snap})

    def _handle_examples_cancel(self):
        """POST /api/examples/cancel {job} → {status, job}: a download, check or
        extraction stops and its files go; a conversion runs to its end and the
        job then ends cancelled. 404 for an unknown job, 409 {reason:
        "finished", job} for one that has ended."""
        body = self._read_json()
        if not isinstance(body, dict):
            return self._json({"error": "malformed JSON body"}, 400)
        jid = body.get("job")
        if isinstance(jid, dict):
            jid = jid.get("id")
        if not isinstance(jid, str) or not jid:
            return self._json({"error": "job is required"}, 400)
        from backend.examples import ExampleError
        try:
            snap = _examples().cancel(jid)
        except ExampleError as exc:
            return self._json(self._example_refusal(exc), exc.status)
        if snap is None:
            return self._json({"error": "unknown job"}, 404)
        return self._json({"status": "ok", "job": snap})

    # ---- QC backfill (see _QC_JOBS) ---------------------------------------

    def _handle_qc_compute(self):
        """POST /api/qc/compute {dataset, force?}
              → {status:"ready"}                  qc.json is already on disk
              → {status:"running", job_id}        computing, or joined a job
                                                  already computing this dataset

        The point of the endpoint is a distinction the viewer cannot otherwise
        make: a dataset with no qc.json has not been MEASURED yet, which is a
        different statement from a dataset whose metrics were computed and came
        back empty. This produces the measurement; qc.json remains the only
        place the answer lives, and the client re-fetches it on "done".
        """
        body = self._read_json() or {}
        name = body.get("dataset")
        force = bool(body.get("force"))
        if not name or not isinstance(name, str):
            return self._json({"error": "dataset is required"}, 400)

        # backend.qc imports numpy at module scope. serve.sh deliberately
        # supports running without the analysis extras (viewing converted data
        # is pure stdlib), so a missing numpy is a known, reportable state for
        # this one feature — not a 500. Imported lazily inside the handler for
        # the same reason as the other analysis routes.
        try:
            from backend import qc
        except ImportError as exc:
            return self._json(
                {"error": f"quality-control metrics require numpy/scipy ({exc})"}, 503)

        # Every name from the network goes through qc._safe_dataset_dir, which
        # rejects separators and realpath-confines the result to datasets/ —
        # so "../../etc" cannot resolve, and a symlink out of the tree cannot
        # either. None means "unsafe or absent"; both are the client's error.
        ddir = qc._safe_dataset_dir(qc._datasets_root(), name)
        if ddir is None:
            return self._json({"error": f"unknown dataset: {name!r}"}, 400)
        if not qc._is_converted(ddir):
            return self._json(
                {"error": f"{name} is not a converted dataset (no meta.json)"}, 400)

        # Decide under the lock so the in-flight check and the registration are
        # one atomic step; build the reply here but send it after releasing,
        # since writing to a socket while holding the table is needless.
        reply = None
        job_id = None
        now = time.time()
        with _QC_JOBS_LOCK:
            _reap_qc_jobs(now)
            # Dedupe takes priority over the on-disk check: while a job is
            # running the file may be absent, half-written, or (for a forced
            # recompute) stale, and the only honest answer in all three cases
            # is "that job, the one already doing this".
            running = _QC_JOBS_BY_DATASET.get(name)
            if running and _QC_JOBS.get(running, {}).get("status") == "running":
                reply = {"status": "running", "job_id": running}
            elif qc._has_qc(ddir) and not force:
                reply = {"status": "ready"}
            else:
                job_id = uuid.uuid4().hex[:12]
                _QC_JOBS[job_id] = {"status": "running", "pct": 0,
                                    "msg": "starting", "dataset": name,
                                    "started_at": now, "finished_at": None,
                                    "error": None}
                _QC_JOBS_BY_DATASET[name] = job_id
        if reply is not None:
            return self._json(reply)

        def _progress(pct, msg):
            with _QC_JOBS_LOCK:
                job = _QC_JOBS.get(job_id)
                if job is None or job["status"] != "running":
                    return
                # Monotonic, and capped below 100: the job is only finished
                # when qc.json is actually on disk, so nothing before that is
                # allowed to display as complete.
                job["pct"] = max(job["pct"], min(99, int(pct)))
                job["msg"] = str(msg)

        def _run():
            try:
                # Bounded fan-out (see _QC_SEMAPHORE). Acquired here, not around
                # the whole worker, so a queued job still owns a live job record
                # the client can poll — it just reports "starting" until a slot
                # frees. Never taken while holding _QC_JOBS_LOCK.
                with _QC_SEMAPHORE:
                    summary = qc.compute_and_write_qc(ddir, progress=_progress)
                # compute_and_write_qc swallows its own errors and returns None,
                # so None here means it genuinely failed to produce a file. A
                # summary with `available: []` is NOT a failure — qc.json was
                # written and truthfully reports nothing recognized, which is
                # the answer the viewer needs to be able to state.
                if summary is None:
                    raise RuntimeError("qc.json could not be written "
                                       "(see server log for the cause)")
                with _QC_JOBS_LOCK:
                    job = _QC_JOBS.get(job_id)
                    if job is not None:
                        job.update(status="done", pct=100, msg="qc.json written",
                                   finished_at=time.time())
            except Exception as exc:
                tb = traceback.format_exc()
                sys.stderr.write(tb)
                with _QC_JOBS_LOCK:
                    job = _QC_JOBS.get(job_id)
                    if job is not None:
                        job.update(status="error", msg="failed",
                                   error=f"{type(exc).__name__}: {exc}",
                                   finished_at=time.time())
            finally:
                # Release the dedupe slot on EVERY path, including the one
                # where the job record was already reaped. A failure that left
                # the name registered would wedge the dataset as permanently
                # busy and make a retry impossible.
                with _QC_JOBS_LOCK:
                    if _QC_JOBS_BY_DATASET.get(name) == job_id:
                        del _QC_JOBS_BY_DATASET[name]

        threading.Thread(target=_run, daemon=True,
                         name=f"qc-{name[:32]}").start()
        return self._json({"status": "running", "job_id": job_id})

    # ---- AnnData data-model panel (Sample QC) -----------------------------
    # Both routes below re-open the dataset's ORIGINAL .h5ad — unlike every
    # other QC route, which only ever reads the converted dataset. The path
    # is best-effort (meta.provenance.source_h5ad, recorded not copied), so
    # both handlers answer with HTTP 200 + {"available": false, "reason": …}
    # for every state the user didn't cause (source moved/deleted, no source
    # recorded, the file failed to open) — never a 404/500 for
    # those. Only a malformed/unsafe request from the client is a 4xx.
    #
    # Dataset-dir resolution deliberately uses _dataset_dir_or_error (the
    # SAME helper diffexp/colocalize/region_summary/surface_depth use), NOT
    # qc._safe_dataset_dir. The two differ on purpose: qc._safe_dataset_dir
    # additionally realpath-resolves and rejects a target outside
    # DATASETS_DIR, which breaks a dataset directory that is itself a
    # SYMLINK — a deliberate, admin-placed setup this codebase already
    # supports everywhere else (e.g. several checkouts sharing one
    # converted-datasets store to avoid duplicating multi-GB data). Every
    # other route only validates the CLIENT-supplied `name` string
    # (_is_safe_dataset_name — no '..'/'/' traversal) and then trusts
    # whatever DATASETS_DIR/<name> resolves to, symlink or not; the trust
    # boundary is the same here — a client still cannot pick where the
    # symlink points, only which already-admin-placed dataset to read.
    def _adata_source(self, dataset_dir: str, body: dict) -> dict:
        """The .h5ad an AnnData-model request reads: the dataset's ORIGINAL
        file (adata_model.resolve_source_h5ad), or — with `export_file` in
        the body — a bundle the Export sheet wrote into this dataset's
        exports/ directory, so a written file can be browsed exactly like
        the file it came from. `export_file` is a bare file name (no path),
        must end in .h5ad and must resolve inside exports/."""
        name = body.get("export_file")
        if not name:
            # An atlas: one section's file, and its rows when the file held
            # several (adata_model.resolve_atlas_section); `section` picks it.
            try:
                with open(os.path.join(dataset_dir, "meta.json")) as fh:
                    meta = json.load(fh)
            except (OSError, ValueError):
                meta = {}
            if meta.get("atlas"):
                from backend import adata_model
                return adata_model.resolve_atlas_section(meta, body.get("section"))
            return adata_model_resolve(dataset_dir)
        if not isinstance(name, str) or "/" in name or "\\" in name or not name.endswith(".h5ad") \
                or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9 ._-]*\.h5ad", name):
            return {"ok": False, "reason": "export_missing", "path": None}
        from backend import export_folders as XF
        root = os.path.realpath(XF.exports_dir(dataset_dir))
        path = os.path.realpath(os.path.join(root, name))
        if not path.startswith(root + os.sep) or not os.path.isfile(path):
            return {"ok": False, "reason": "export_missing", "path": path}
        return {"ok": True, "path": path}

    def _handle_adata_structure(self):
        """POST /api/qc/adata_structure {dataset} → the 8-category AnnData
        structure listing, or {available:false, reason} — see module doc of
        backend/adata_model.py for the full response shape.

        `reason` distinguishes three different failure kinds a client must
        tell apart: "no_provenance"/"source_missing" (the recorded original
        file is absent — nothing to open) vs "open_failed" (the file exists
        but anndata could not read it — corrupt/unsupported/permission
        error). A rejected/unknown dataset NAME is a different case again —
        a plain 4xx, never wrapped in this shape, so it can never be
        mistaken for "the AnnData file itself has a problem"."""
        body = self._read_json() or {}
        dataset_dir, err = self._dataset_dir_or_error(body)
        if err:
            return err
        name = body.get("dataset")
        if not os.path.isfile(os.path.join(dataset_dir, "meta.json")):
            return self._json(
                {"error": f"{name} is not a converted dataset (no meta.json)"}, 400)
        try:
            from backend import adata_model
        except ImportError as exc:
            return self._json(
                {"error": f"AnnData structure preview requires anndata ({exc})"}, 503)
        src = self._adata_source(dataset_dir, body)
        # An atlas: its sections and the one shown, for the panel's picker.
        about = {k: src[k] for k in ("sections", "section", "split") if k in src}
        if not src["ok"]:
            return self._json({"available": False, "reason": src["reason"],
                               "source_h5ad": src.get("path"), **about,
                               **({"detail": src["detail"]} if src.get("detail") else {})})
        try:
            structure = adata_model.get_structure(src["path"], rows=src.get("rows"))
        except Exception as exc:
            return self._json({"available": False, "reason": "open_failed",
                               "source_h5ad": src["path"], "detail": str(exc), **about})
        structure["available"] = True
        structure["source_h5ad"] = src["path"]
        structure.update(about)
        return self._json(structure)

    def _handle_wizard_adata_preview(self):
        """POST /api/wizard/adata_preview {h5ad_path, category, key?, limit?}
        → a bounded preview of one entry of the file still inside the import
        wizard, or {available:false, reason}.

        The source goes through the SAME trusted resolution as /api/introspect
        (_resolve_h5ad_path: the server path the wizard itself was given). category is
        an explicit allowlist and key must be a direct child of that container
        in the live file — both re-checked inside
        adata_model.get_wizard_preview; an invalid one is a 400. The row limit
        is clamped server-side there too. A source that can no longer be
        found/opened is reported as unavailable, never as a crash."""
        body = self._read_json()
        if body is None:
            return self._json({"error": "malformed JSON body"}, 400)
        if not isinstance(body, dict):
            return self._json({"error": "the body must be a JSON object"}, 400)
        if body.get("h5ad_path") is not None and not isinstance(body["h5ad_path"], str):
            return self._json({"error": "h5ad_path must be a string"}, 400)
        category = body.get("category")
        key = body.get("key")
        if not isinstance(category, str) or not category:
            return self._json({"error": "category is required"}, 400)
        if key is not None and not isinstance(key, str):
            return self._json({"error": "key must be a string"}, 400)
        try:
            from backend import adata_model
        except ImportError as exc:
            return self._json({"error": f"AnnData preview requires anndata ({exc})"}, 503)
        if category not in adata_model.WIZARD_PREVIEW_CATEGORIES:
            return self._json({"error": f"preview not available for category {category!r}"}, 400)
        try:
            h5ad_path = self._resolve_h5ad_path(body, preview=True)
        except FileNotFoundError:
            return self._json({"available": False, "reason": "source_missing"})
        except ValueError as exc:
            return self._json({"error": str(exc)}, 400)
        try:
            result = adata_model.get_wizard_preview(h5ad_path, category, key, body.get("limit", 10))
        except FileNotFoundError:
            return self._json({"available": False, "reason": "source_missing"})
        except (KeyError, ValueError) as exc:
            return self._json({"error": str(exc).strip("'\"")}, 400)
        except Exception as exc:
            return self._json({"available": False, "reason": "open_failed", "detail": str(exc)[:200]})
        result["available"] = True
        result["source"] = os.path.basename(h5ad_path)
        return self._json(result)

    def _handle_adata_preview(self):
        """POST /api/qc/adata_preview {dataset, category, key?, limit?} →
        a bounded .head()-like preview for one entry, or {available:false,
        reason}. `category`/`key` are re-validated against the LIVE AnnData
        object inside adata_model.get_preview — never trusted from the
        client beyond routing an unknown value to a 400. See
        _handle_adata_structure for why dataset-dir resolution and the
        reason vocabulary are what they are."""
        body = self._read_json() or {}
        category = body.get("category")
        key = body.get("key")
        limit = body.get("limit", 10)
        dataset_dir, err = self._dataset_dir_or_error(body)
        if err:
            return err
        name = body.get("dataset")
        if not category or not isinstance(category, str):
            return self._json({"error": "category is required"}, 400)
        if not os.path.isfile(os.path.join(dataset_dir, "meta.json")):
            return self._json(
                {"error": f"{name} is not a converted dataset (no meta.json)"}, 400)
        try:
            from backend import adata_model
        except ImportError as exc:
            return self._json(
                {"error": f"AnnData structure preview requires anndata ({exc})"}, 503)
        src = self._adata_source(dataset_dir, body)
        if not src["ok"]:
            return self._json({"available": False, "reason": src["reason"],
                               "source_h5ad": src.get("path")})
        try:
            result = adata_model.get_preview(src["path"], category, key, limit, rows=src.get("rows"))
        except (KeyError, ValueError) as exc:
            return self._json({"error": str(exc)}, 400)
        except Exception as exc:
            return self._json({"available": False, "reason": "open_failed",
                               "source_h5ad": src["path"], "detail": str(exc)})
        result["available"] = True
        return self._json(result)

    def _adata_stats_cached(self, h5ad_path: str, category: str, key, rows=None, rows_key=None):
        """Cache + in-flight dedup wrapper around adata_model.get_stats — see
        _ADATA_STATS_CACHE's comment for the invalidation/dedup contract.
        Raises exactly what get_stats raises (ValueError/KeyError/other);
        only a SUCCESSFUL result is cached, so a failed scan is retried
        (never permanently poisoned) the next time it is requested. `rows`
        (one atlas section's rows) is keyed by `rows_key`, the section."""
        from backend import adata_model

        real = os.path.realpath(h5ad_path)
        try:
            st = os.stat(real)
        except OSError:
            st = None
        cache_key = (real, st.st_size if st else None, st.st_mtime_ns if st else None,
                     category, key, rows_key if rows is not None else None)

        while True:
            with _ADATA_STATS_LOCK:
                if cache_key in _ADATA_STATS_CACHE:
                    ok, payload = _ADATA_STATS_CACHE[cache_key]
                    if ok:
                        return payload
                    raise payload
                ev = _ADATA_STATS_INFLIGHT.get(cache_key)
                if ev is None:
                    ev = threading.Event()
                    _ADATA_STATS_INFLIGHT[cache_key] = ev
                    owner = True
                else:
                    owner = False
            if not owner:
                ev.wait(timeout=600)
                continue  # loop back — the owner's result is now in the cache

            try:
                result = adata_model.get_stats(h5ad_path, category, key, rows=rows)
                with _ADATA_STATS_LOCK:
                    _ADATA_STATS_CACHE[cache_key] = (True, result)
                return result
            except (ValueError, KeyError) as exc:
                with _ADATA_STATS_LOCK:
                    _ADATA_STATS_CACHE[cache_key] = (False, exc)
                raise
            finally:
                with _ADATA_STATS_LOCK:
                    _ADATA_STATS_INFLIGHT.pop(cache_key, None)
                ev.set()

    def _handle_adata_stats(self):
        """POST /api/qc/adata_stats {dataset, category, key?} → exact,
        chunked statistics for ONE field, computed only because the client
        just asked for it (never on structure/preview load). Same dataset-dir
        resolution, source-file resolution and reason vocabulary as
        _handle_adata_structure/_handle_adata_preview — see their comments.
        `category`/`key` are re-validated against the LIVE h5py file inside
        adata_model.get_stats, same allowlist discipline as get_preview."""
        body = self._read_json() or {}
        category = body.get("category")
        key = body.get("key")
        dataset_dir, err = self._dataset_dir_or_error(body)
        if err:
            return err
        name = body.get("dataset")
        if not category or not isinstance(category, str):
            return self._json({"error": "category is required"}, 400)
        if not os.path.isfile(os.path.join(dataset_dir, "meta.json")):
            return self._json(
                {"error": f"{name} is not a converted dataset (no meta.json)"}, 400)
        try:
            from backend import adata_model
        except ImportError as exc:
            return self._json(
                {"error": f"AnnData statistics require anndata ({exc})"}, 503)
        src = self._adata_source(dataset_dir, body)
        if not src["ok"]:
            return self._json({"available": False, "reason": src["reason"],
                               "source_h5ad": src.get("path")})
        try:
            result = self._adata_stats_cached(
                src["path"], category, key, src.get("rows"),
                json.dumps(src.get("split"), sort_keys=True) if src.get("split") else None)
        except (KeyError, ValueError) as exc:
            return self._json({"error": str(exc)}, 400)
        except Exception as exc:
            return self._json({"available": False, "reason": "open_failed",
                               "source_h5ad": src["path"], "detail": str(exc)})
        result["available"] = True
        return self._json(result)

    def _handle_qc_job(self):
        # Reap here as well as in _handle_qc_compute. Once every dataset has its
        # qc.json the compute route stops being called at all, which is exactly
        # when terminal records would otherwise outlive their TTL forever;
        # polling is the one request guaranteed to keep arriving while any job
        # is alive, so it is the reliable sweep point.
        _reap_qc_jobs(time.time())
        """GET /api/qc/job?id=… → {status:"running", pct, msg}
                                | {status:"done", pct:100, dataset}
                                | {status:"error", error}
                                | 404 for an unknown (or long-since reaped) id.

        Never carries the QC payload — on "done" the client re-fetches
        /datasets/<name>/qc.json like any other dataset file, so there is
        exactly one representation of the result.
        """
        from urllib.parse import parse_qs, urlparse

        q = parse_qs(urlparse(self.path).query)
        jid = (q.get("id") or [""])[0]
        with _QC_JOBS_LOCK:
            job = _QC_JOBS.get(jid)
            snap = dict(job) if job else None
        if snap is None:
            return self._json({"error": "unknown job"}, 404)
        if snap["status"] == "done":
            return self._json({"status": "done", "pct": 100,
                               "dataset": snap["dataset"]})
        if snap["status"] == "error":
            return self._json({"status": "error", "error": snap["error"]})
        return self._json({"status": "running", "pct": int(snap["pct"]),
                           "msg": snap["msg"]})

    @staticmethod
    def _apply_atlas_composition(meta: dict, body: dict) -> dict:
        """Bind an atlas meta to the composition the client is viewing.

        An atlas's on-disk meta describes the WHOLE cohort; the browser is
        showing some subset of sections at some level of detail, and the cell
        indices in the request body are indices into THAT composition. Without
        this, index 5 would mean different cells on the two sides.
        """
        if not meta.get("atlas"):
            return meta
        from backend.atlas import bind_composition
        return bind_composition(meta, body.get("atlas_composition"))

    def _handle_region_summary(self):
        """POST /api/region_summary -> the summary of one region.

        Body: {dataset, cell_indices, geometry?, atlas_composition?}. The
        indices are the browser's; `geometry` ({kind: "polygon", points}, in
        viewer coordinates) lets an atlas region be read at full detail. See
        backend/region.py for which cells are read and what they are compared
        with.
        """
        body = self._read_json()
        if body is None:
            return self._json({"error": "malformed JSON body"}, 400)
        dataset_dir, err = self._dataset_dir_or_error(body)
        if err:
            return err
        from backend.diffexp import DiffExpError
        from backend.region import region_summary_request
        try:
            return self._json(region_summary_request(dataset_dir, body))
        except DiffExpError as exc:
            return self._json(exc.result(), 400)
        except ValueError as exc:
            return self._json({"status": "error", "error": str(exc)}, 400)

    def _handle_region_compare(self):
        """POST /api/region_compare -> region A vs region B.

        Body: {dataset, a: {cell_indices, geometry?}, b: {...}, part:
        "groups" | "genes", atlas_composition?}. "groups": each region's
        cells and its counts per categorical level and means per continuous
        column; "genes": the per-cell Wilcoxon of /api/diffexp between the two
        regions over every gene detected in either. Both at full detail where
        both regions have a shape (backend/region.py compare_regions).
        """
        body = self._read_json()
        if body is None:
            return self._json({"error": "malformed JSON body"}, 400)
        dataset_dir, err = self._dataset_dir_or_error(body)
        if err:
            return err
        from backend.diffexp import DiffExpError
        from backend.region import compare_regions
        try:
            return self._json(compare_regions(dataset_dir, body))
        except DiffExpError as exc:
            return self._json(exc.result(), 400)
        except ValueError as exc:
            return self._json({"status": "error", "error": str(exc)}, 400)

    def _handle_surface_depth(self):
        """POST /api/surface_depth → per-cell inward distance from the
        reconstructed 3D tissue surface (see backend/surface_depth.py).

        Body: {dataset, axis_scale?: {x,y,z}}.
        Reply on success:
          {status:"ok", n_cells, max_depth, units, method, n_components,
           units_scaled, cache_key,
           depth_b64: base64(float32[n_cells], NaN where invalid),
           mesh: {vertices, triangles}}
        Reply on failure: {status:"error", reason}.

        The heavy reconstruction is cached in-process keyed by dataset identity,
        cell count, coordinate mtime and axis scale, so repeated activations and
        min/max changes never recompute. Reads only cells.bin — never genes.
        """
        import base64
        import numpy as np

        body = self._read_json() or {}
        name = body.get("dataset")
        if not name or not isinstance(name, str) or not _is_safe_dataset_name(name):
            return self._json({"status": "error", "reason": "bad dataset name"}, 400)
        dataset_dir = os.path.join(DATASETS_DIR, name)
        meta_path = os.path.join(dataset_dir, "meta.json")
        cells_path = os.path.join(dataset_dir, "cells.bin")
        if not os.path.isfile(meta_path) or not os.path.isfile(cells_path):
            return self._json({"status": "error", "reason": "dataset not found"}, 404)

        with open(meta_path) as f:
            meta = json.load(f)
        if (meta.get("spatial") or {}).get("mode") != "3d":
            return self._json({"status": "error",
                               "reason": "Surface depth requires a 3D dataset."}, 400)

        axis_scale = body.get("axis_scale") or None
        units = (meta.get("spatial") or {}).get("units") or "units"
        # Cache key: dataset + cell count + cells.bin mtime (coordinate revision)
        # + axis scale. Camera / depth-interval changes are never part of it.
        key = "{}|{}|{}|{}".format(
            name, meta["n_cells"], int(os.path.getmtime(cells_path)),
            json.dumps(axis_scale, sort_keys=True))

        with _SURFACE_DEPTH_LOCK:
            entry = _SURFACE_DEPTH_CACHE.get(key)
        if entry is None:
            from backend.region import _load_cells_bin
            from backend.surface_depth import compute_surface_depth
            fields = _load_cells_bin(dataset_dir, meta)
            if "z" not in fields:
                return self._json({"status": "error",
                                   "reason": "Dataset has no Z coordinate."}, 400)
            res = compute_surface_depth(
                np.asarray(fields["x"], float),
                np.asarray(fields["y"], float),
                np.asarray(fields["z"], float),
                axis_scale=axis_scale)
            entry = {"key": key, "res": res}
            with _SURFACE_DEPTH_LOCK:
                # Keep the cache tiny — this is a per-dataset singleton result.
                if len(_SURFACE_DEPTH_CACHE) >= 6:
                    _SURFACE_DEPTH_CACHE.pop(next(iter(_SURFACE_DEPTH_CACHE)))
                _SURFACE_DEPTH_CACHE[key] = entry

        res = entry["res"]
        if not res.get("ok"):
            return self._json({"status": "error",
                               "reason": res.get("reason", "reconstruction failed"),
                               "cache_key": key})
        depth = np.ascontiguousarray(res["depth"], dtype=np.float32)
        return self._json({
            "status": "ok",
            "cache_key": key,
            "n_cells": int(depth.size),
            "max_depth": res["max_depth"],
            "units": units,
            "method": res["method"],
            "alpha": res["alpha"],
            "n_components": res["n_components"],
            "units_scaled": res["units_scaled"],
            "depth_b64": base64.b64encode(depth.tobytes()).decode("ascii"),
            "mesh": res["mesh"],
        })

    def _handle_colocalize(self):
        """POST /api/colocalize → cell-type colocalization matrix.

        Body: {dataset, mode: 'knn'|'radius', k?, max_distance?, radius?,
               section_filter?, atlas_composition?}. On an atlas: the shown
        sections, every cell of each, neighbours within a section.
        Validation errors come back as 400; computation errors (e.g. radius
        cap exceeded) come back as 400 with the structured error JSON.
        See backend/colocalize.py for the full contract.
        """
        body = self._read_json() or {}
        dataset_name = body.get("dataset")
        if not dataset_name or not isinstance(dataset_name, str):
            return self._json({"error": "Missing 'dataset'"}, 400)
        if not _is_safe_dataset_name(dataset_name):
            return self._json({"error": f"unsafe dataset name {dataset_name!r}"}, 400)
        dataset_dir = os.path.join(DATASETS_DIR, dataset_name)
        if not os.path.isdir(dataset_dir):
            return self._json({"error": f"dataset {dataset_name!r} not found"}, 404)
        from backend.colocalize import colocalize
        try:
            result = colocalize(dataset_dir, body)
        except ValueError as exc:
            return self._json({"status": "error", "error": str(exc)}, 400)
        # Map errors emitted by colocalize() itself (radius cap, no dataset)
        # to a 400 so the frontend can distinguish from a 500.
        if isinstance(result, dict) and result.get("status") == "error":
            return self._json(result, 400)
        return self._json(result)

    def _handle_colocalize_ladder(self):
        """POST /api/colocalize_ladder → the matrix at EVERY k or radius.

        Body: {dataset, mode: 'knn'|'radius', k_max?, k_step?, max_distance?,
               radius_max?, radius_step?, section_filter?, atlas_composition?}.
        One neighbour search at the largest rung answers every rung; each is
        exactly /api/colocalize's matrix at that k or radius, returned as
        rung-major counts (base64) for the panel to scrub client-side. Same
        population, budgets (-> 400 with the same codes) and disk cache
        conventions as /api/colocalize. See backend/colocalize.py.
        """
        body = self._read_json() or {}
        dataset_name = body.get("dataset")
        if not dataset_name or not isinstance(dataset_name, str):
            return self._json({"error": "Missing 'dataset'"}, 400)
        if not _is_safe_dataset_name(dataset_name):
            return self._json({"error": f"unsafe dataset name {dataset_name!r}"}, 400)
        dataset_dir = os.path.join(DATASETS_DIR, dataset_name)
        if not os.path.isdir(dataset_dir):
            return self._json({"error": f"dataset {dataset_name!r} not found"}, 404)
        from backend.colocalize import colocalize_ladder
        try:
            result = colocalize_ladder(dataset_dir, body)
        except ValueError as exc:
            return self._json({"status": "error", "error": str(exc)}, 400)
        if isinstance(result, dict) and result.get("status") == "error":
            return self._json(result, 400)
        return self._json(result)

    def _dataset_dir_or_error(self, body):
        """Shared dataset-name validation for the diffexp endpoints.

        Returns (dataset_dir, None) or (None, response) — the same three checks
        _handle_colocalize does inline, factored out because two endpoints need
        them identically.
        """
        name = body.get("dataset")
        if not name or not isinstance(name, str):
            return None, self._json({"error": "Missing 'dataset'"}, 400)
        if not _is_safe_dataset_name(name):
            return None, self._json({"error": f"unsafe dataset name {name!r}"}, 400)
        dataset_dir = os.path.join(DATASETS_DIR, name)
        if not os.path.isdir(dataset_dir):
            return None, self._json({"error": f"dataset {name!r} not found"}, 404)
        return dataset_dir, None

    def _handle_diffexp(self):
        """POST /api/diffexp -> differential expression between two groups.

        Body: {dataset, field, group_a, group_b, min_total?, method?,
        section_filter?, within_field?, within_level?, atlas_composition?}.
        In an atlas it compares the sections the composition shows, every
        cell of each. Returns the full compact result table plus a summary
        (the test, the sections, the scope); the expression matrix never
        leaves the server. Structured errors (unknown level or section,
        identical groups, too few cells or sections, no expression matrix)
        come back as 400 so the UI can explain what to do next. See
        backend/diffexp.py for the contract and method.
        """
        body = self._read_json() or {}
        dataset_dir, err = self._dataset_dir_or_error(body)
        if err:
            return err
        from backend.diffexp import diffexp, DiffExpError
        try:
            return self._json(diffexp(dataset_dir, body))
        except DiffExpError as exc:
            return self._json(exc.result(), 400)
        except ValueError as exc:
            return self._json({"status": "error", "error": str(exc)}, 400)

    def _handle_diffexp_values(self):
        """POST /api/diffexp_values -> per-cell values for the violin genes.

        Body: /api/diffexp's, plus genes: [...]; the cells /api/diffexp
        compares for it. Capped at MAX_VALUE_GENES genes and stride-sampled
        per group, so this stays a small payload for the currently shown
        violins rather than a matrix dump.
        """
        body = self._read_json() or {}
        dataset_dir, err = self._dataset_dir_or_error(body)
        if err:
            return err
        from backend.diffexp import diffexp_values, DiffExpError
        try:
            return self._json(diffexp_values(dataset_dir, body))
        except DiffExpError as exc:
            return self._json(exc.result(), 400)
        except ValueError as exc:
            return self._json({"status": "error", "error": str(exc)}, 400)

    def _handle_diffexp_totals(self):
        """POST /api/diffexp_totals -> each group's per-cell totals as a histogram.

        Body: {dataset, field, group_a, group_b, section_filter?,
        within_field?, within_level?, atlas_composition?}. Shared edges and
        two short count arrays, from which the panel's minimum-total control
        is set; see backend/diffexp.py (Minimum total).
        """
        body = self._read_json() or {}
        dataset_dir, err = self._dataset_dir_or_error(body)
        if err:
            return err
        from backend.diffexp import diffexp_totals, DiffExpError
        try:
            return self._json(diffexp_totals(dataset_dir, body))
        except DiffExpError as exc:
            return self._json(exc.result(), 400)
        except ValueError as exc:
            return self._json({"status": "error", "error": str(exc)}, 400)

    # ---- UMAP Communities (see _COMMUNITY_JOBS) ---------------------------

    def _handle_communities(self):
        """POST /api/communities → exploratory HDBSCAN groups over a STORED
        2D embedding. NOT Leiden and not cell types; see the module docstring
        in backend/communities.py for why, and for the payload contract.

        Body: {dataset, embedding, detail, atlas_composition?}
        Reply: {status:"ok", ...}            already cached — answered now
             | {status:"running", job_id}    computing, or joined a run
                                             already computing this exact key
             | 503                           HDBSCAN dependency unavailable
             | 400                           structured DiffExpError

        A cached answer is returned INLINE rather than through the job, which
        is what makes switching between the UMAP and the tissue, or leaving
        and re-entering the tab, free. The job record itself never carries the
        payload: on "done" the client re-POSTs here and is served from the
        cache, exactly as /api/qc/job hands back to qc.json.
        """
        body = self._read_json() or {}
        dataset_dir, err = self._dataset_dir_or_error(body)
        if err:
            return err

        # numpy at module scope in communities.py, and scikit-learn inside the
        # computation. Imported lazily inside the handler like every other
        # analysis route, so a server without the analysis extras still serves
        # everything else (see serve.sh).
        try:
            from backend import communities
        except ImportError as exc:
            return self._json(
                {"status": "error", "code": "numpy_unavailable",
                 "error": f"UMAP Communities requires numpy/scipy ({exc})."},
                503)
        from backend.diffexp import DiffExpError

        # Cheap path first: an answer already on disk is returned without ever
        # touching the job table.
        try:
            hit = communities.peek_cached(dataset_dir, body)
        except Exception:
            hit = None
        if hit is not None:
            return self._json(hit)

        ok, why = communities.hdbscan_available()
        if not ok:
            return self._json(
                {"status": "error", "code": "hdbscan_unavailable",
                 "error": why}, 503)

        # No cache key means the request itself is refusable (unknown
        # embedding, missing file, too few or too many cells). Let compute()
        # raise the properly worded DiffExpError rather than inventing one.
        key = communities.cache_key_for(dataset_dir, body)
        if key is None:
            try:
                return self._json(communities.compute(dataset_dir, body))
            except DiffExpError as exc:
                return self._json(exc.result(), 400)
            except ValueError as exc:
                return self._json({"status": "error", "error": str(exc)}, 400)

        reply = None
        job_id = None
        now = time.time()
        with _COMMUNITY_JOBS_LOCK:
            _reap_community_jobs(now)
            running = _COMMUNITY_JOBS_BY_KEY.get(key)
            if running and _COMMUNITY_JOBS.get(running, {}).get("status") == "running":
                reply = {"status": "running", "job_id": running}
            else:
                job_id = uuid.uuid4().hex[:12]
                _COMMUNITY_JOBS[job_id] = {
                    "status": "running", "pct": 0, "msg": "starting",
                    "dataset": body.get("dataset"), "key": key,
                    "started_at": now, "finished_at": None, "error": None,
                    "code": None}
                _COMMUNITY_JOBS_BY_KEY[key] = job_id
        if reply is not None:
            return self._json(reply)

        def _progress(pct, msg):
            with _COMMUNITY_JOBS_LOCK:
                job = _COMMUNITY_JOBS.get(job_id)
                if job is None or job["status"] != "running":
                    return
                # Monotonic and capped below 100: the run is finished only when
                # the cache entry is on disk, so nothing before that displays
                # as complete.
                job["pct"] = max(job["pct"], min(99, int(pct)))
                job["msg"] = str(msg)

        def _run():
            try:
                with _COMMUNITY_SEMAPHORE:
                    communities.compute(dataset_dir, body, progress=_progress)
                with _COMMUNITY_JOBS_LOCK:
                    job = _COMMUNITY_JOBS.get(job_id)
                    if job is not None:
                        job.update(status="done", pct=100, msg="communities ready",
                                   finished_at=time.time())
            except DiffExpError as exc:
                # A refusal the user can act on (too few cells, no HDBSCAN,
                # unknown embedding), carried through with its code so the
                # panel can word it the same way the inline path would.
                with _COMMUNITY_JOBS_LOCK:
                    job = _COMMUNITY_JOBS.get(job_id)
                    if job is not None:
                        job.update(status="error", msg="failed",
                                   code=exc.code, error=str(exc),
                                   finished_at=time.time())
            except Exception as exc:
                tb = traceback.format_exc()
                sys.stderr.write(tb)
                with _COMMUNITY_JOBS_LOCK:
                    job = _COMMUNITY_JOBS.get(job_id)
                    if job is not None:
                        job.update(status="error", msg="failed", code="failed",
                                   error=f"{type(exc).__name__}: {exc}",
                                   finished_at=time.time())
            finally:
                # Release the dedupe slot on EVERY path, including the one where
                # the record was already reaped: a failure that left the key
                # registered would wedge that preset as permanently busy.
                with _COMMUNITY_JOBS_LOCK:
                    if _COMMUNITY_JOBS_BY_KEY.get(key) == job_id:
                        del _COMMUNITY_JOBS_BY_KEY[key]

        threading.Thread(target=_run, daemon=True,
                         name=f"communities-{key[:12]}").start()
        return self._json({"status": "running", "job_id": job_id})

    def _handle_communities_job(self):
        """GET /api/communities/job?id=… → {status:"running", pct, msg}
                                         | {status:"done"}
                                         | {status:"error", code, error}
                                         | 404 for an unknown (or reaped) id.

        Never carries the result — on "done" the client re-POSTs
        /api/communities and is answered from the cache, so there is exactly
        one representation of a community result.
        """
        from urllib.parse import parse_qs, urlparse

        # Same sweep point as the QC poller: once every preset a session uses
        # is cached the compute route stops being called, which is exactly when
        # terminal records would otherwise outlive their TTL unswept.
        with _COMMUNITY_JOBS_LOCK:
            _reap_community_jobs(time.time())
            q = parse_qs(urlparse(self.path).query)
            jid = (q.get("id") or [""])[0]
            job = _COMMUNITY_JOBS.get(jid)
            snap = dict(job) if job else None
        if snap is None:
            return self._json({"error": "unknown job"}, 404)
        if snap["status"] == "done":
            return self._json({"status": "done", "pct": 100})
        if snap["status"] == "error":
            return self._json({"status": "error", "code": snap.get("code"),
                               "error": snap["error"]})
        return self._json({"status": "running", "pct": int(snap["pct"]),
                           "msg": snap["msg"]})

    def _handle_community_diffexp(self):
        """POST /api/community_diffexp -> marker genes for one community.

        Body: {dataset, key, community, atlas_composition?}. Compares that
        community against every OTHER cell the embedding placed, through the
        same statistical core /api/diffexp uses (backend/diffexp.py's
        compute_diffexp) — same normalization, same Wilcoxon, same BH, same
        log2FC convention — and returns the same payload shape, so the
        existing Analysis renderer draws it unchanged.
        """
        body = self._read_json() or {}
        dataset_dir, err = self._dataset_dir_or_error(body)
        if err:
            return err
        from backend.communities import community_diffexp
        from backend.diffexp import DiffExpError
        try:
            return self._json(community_diffexp(dataset_dir, body))
        except DiffExpError as exc:
            return self._json(exc.result(), 400)
        except ValueError as exc:
            return self._json({"status": "error", "error": str(exc)}, 400)

    def _handle_community_diffexp_values(self):
        """POST /api/community_diffexp_values -> per-cell values for the
        violin genes of a community comparison. The counterpart of
        /api/diffexp_values, on the same masks as /api/community_diffexp.
        """
        body = self._read_json() or {}
        dataset_dir, err = self._dataset_dir_or_error(body)
        if err:
            return err
        from backend.communities import community_diffexp_values
        from backend.diffexp import DiffExpError
        try:
            return self._json(community_diffexp_values(dataset_dir, body))
        except DiffExpError as exc:
            return self._json(exc.result(), 400)
        except ValueError as exc:
            return self._json({"status": "error", "error": str(exc)}, 400)

    def _handle_lr_pairs(self):
        """POST /api/lr_pairs -> every measurable ligand-receptor pair, ranked.

        Body: {dataset, resource?, min_pct?, k?, section_filter?,
        atlas_composition?} (an atlas: the shown sections, every cell). The ranking
        is NON-spatial (NATMI expression specificity) and comes from two
        cell-type x gene matrices computed once per composition, so the whole
        resource is scored in one pass rather than per pair. The spatial score
        for a chosen pair is a separate call. See backend/lr.py.
        """
        body = self._read_json() or {}
        dataset_dir, err = self._dataset_dir_or_error(body)
        if err:
            return err
        from backend.lr import lr_pairs, DiffExpError
        try:
            return self._json(lr_pairs(dataset_dir, body))
        except DiffExpError as exc:
            return self._json(exc.result(), 400)
        except ValueError as exc:
            return self._json({"status": "error", "error": str(exc)}, 400)

    def _handle_lr_score(self):
        """POST /api/lr_score -> one pair, scored spatially, on demand.

        Body: {dataset, ligand, receptor, statistic?, k?, radius?,
        section_filter?, atlas_composition?} (an atlas: the shown sections,
        every cell). `statistic` is "morans" (bivariate Moran's R, with a
        closed-form p-value) or "exposure" (share of receptor+ cells with a
        ligand+ cell within `radius`). Returns the number, a sender x receiver
        matrix and one value per cell for painting. Never precomputed: see the
        module docstring in backend/lr.py for why.
        """
        body = self._read_json() or {}
        dataset_dir, err = self._dataset_dir_or_error(body)
        if err:
            return err
        from backend.lr import lr_score, DiffExpError
        try:
            return self._json(lr_score(dataset_dir, body))
        except DiffExpError as exc:
            return self._json(exc.result(), 400)
        except ValueError as exc:
            return self._json({"status": "error", "error": str(exc)}, 400)

    def _handle_moran(self):
        """POST /api/moran -> Global Moran's I for every eligible gene.

        Body: {dataset, k?, min_pct?, section_filter?, atlas_composition?}
        (an atlas: the shown sections, every cell). Returns the ranked
        table plus a summary; per-cell values are never included here.
        See backend/moran.py for the weights, the formula and the caching.
        """
        body = self._read_json() or {}
        dataset_dir, err = self._dataset_dir_or_error(body)
        if err:
            return err
        from backend.moran import moran_global
        from backend.diffexp import DiffExpError
        try:
            return self._json(moran_global(dataset_dir, body))
        except DiffExpError as exc:
            return self._json(exc.result(), 400)
        except ValueError as exc:
            return self._json({"status": "error", "error": str(exc)}, 400)

    def _handle_multiomics(self, op):
        """POST /api/multiomics/{features,feature,coupling}.

        Body: {dataset, ...}; see backend/multiomics.py for each op's params,
        transforms and caching. User-actionable refusals (no modalities, an
        atlas, an unknown feature) are 400.
        """
        from backend.multiomics import ROUTES
        fn = ROUTES.get(op)
        if fn is None:
            return self._json({"error": f"unknown multiomics op {op!r}"}, 404)
        body = self._read_json() or {}
        dataset_dir, err = self._dataset_dir_or_error(body)
        if err:
            return err
        from backend.diffexp import DiffExpError
        try:
            return self._json(fn(dataset_dir, body))
        except DiffExpError as exc:
            return self._json(exc.result(), 400)
        except ValueError as exc:
            return self._json({"status": "error", "error": str(exc)}, 400)

    def _handle_annotation_match(self):
        """POST /api/annotation_match -> which annotation matches the hotspot.

        Body: {dataset, gene, k?, min_pct?, alpha?, metric?,
        atlas_composition?}. Reuses the CACHED
        Local Moran result for the gene; never recomputes Moran's I.
        See backend/annotation_match.py for the metric and the filtering rules.
        """
        body = self._read_json() or {}
        dataset_dir, err = self._dataset_dir_or_error(body)
        if err:
            return err
        from backend.annotation_match import annotation_match
        from backend.diffexp import DiffExpError
        try:
            return self._json(annotation_match(dataset_dir, body))
        except DiffExpError as exc:
            return self._json(exc.result(), 400)
        except ValueError as exc:
            return self._json({"status": "error", "error": str(exc)}, 400)

    def _handle_similar_genes(self):
        """POST /api/similar_genes -> genes whose hotspot overlaps this one's.

        Body: {dataset, gene, k?, min_pct?, alpha?, candidates?, metric?,
        atlas_composition?}.
        Builds the packed hotspot index lazily on the first call and reuses it
        afterwards. See backend/similar_genes.py for the bound on the search.
        """
        body = self._read_json() or {}
        dataset_dir, err = self._dataset_dir_or_error(body)
        if err:
            return err
        from backend.similar_genes import similar_genes
        from backend.diffexp import DiffExpError
        try:
            return self._json(similar_genes(dataset_dir, body))
        except DiffExpError as exc:
            return self._json(exc.result(), 400)
        except ValueError as exc:
            return self._json({"status": "error", "error": str(exc)}, 400)

    def _handle_similar_genes_overlap(self):
        """POST /api/similar_genes_overlap -> per-cell classes for ONE pair.

        Body: {dataset, gene, candidate, ..., atlas_composition?}. One pair at
        a time: the client only ever draws the comparison it is currently
        showing; on an atlas, one class per cell it holds, in its cell order.
        """
        body = self._read_json() or {}
        dataset_dir, err = self._dataset_dir_or_error(body)
        if err:
            return err
        from backend.similar_genes import similar_genes_overlap
        from backend.diffexp import DiffExpError
        try:
            return self._json(similar_genes_overlap(dataset_dir, body))
        except DiffExpError as exc:
            return self._json(exc.result(), 400)
        except ValueError as exc:
            return self._json({"status": "error", "error": str(exc)}, 400)

    def _handle_colocalization_limits(self):
        """POST /api/colocalization_limits → safe K/Radius UI ranges.

        The expensive first calculation is persisted per dataset population;
        later panel opens and server restarts read the versioned cache entry.
        """
        body = self._read_json() or {}
        dataset_name = body.get("dataset")
        if not dataset_name or not isinstance(dataset_name, str):
            return self._json({"error": "Missing 'dataset'"}, 400)
        if not _is_safe_dataset_name(dataset_name):
            return self._json({"error": f"unsafe dataset name {dataset_name!r}"}, 400)
        dataset_dir = os.path.join(DATASETS_DIR, dataset_name)
        if not os.path.isdir(dataset_dir):
            return self._json({"error": f"dataset {dataset_name!r} not found"}, 404)
        from backend.colocalize import colocalization_limits
        try:
            result = colocalization_limits(dataset_dir, body)
        except ValueError as exc:
            return self._json({"status": "error", "error": str(exc)}, 400)
        if isinstance(result, dict) and result.get("status") == "error":
            return self._json(result, 400)
        return self._json(result)

    def _handle_neighborhood(self):
        """POST /api/neighborhood → single reference-cell KNN/Radius neighbors.

        Body: {dataset, reference_index, mode: 'knn'|'radius', k?,
               max_distance?, radius?, section_filter?}.
        Powers the Stats > Colocalization tab's interactive neighborhood
        preview — a lightweight, single-cell counterpart to /api/colocalize
        that reuses the same population/coordinate/distance rules (see
        backend/colocalize.py's module docstring) but never touches the
        disk-cached A→B matrix.
        """
        body = self._read_json() or {}
        dataset_name = body.get("dataset")
        if not dataset_name or not isinstance(dataset_name, str):
            return self._json({"error": "Missing 'dataset'"}, 400)
        if not _is_safe_dataset_name(dataset_name):
            return self._json({"error": f"unsafe dataset name {dataset_name!r}"}, 400)
        dataset_dir = os.path.join(DATASETS_DIR, dataset_name)
        if not os.path.isdir(dataset_dir):
            return self._json({"error": f"dataset {dataset_name!r} not found"}, 404)
        from backend.colocalize import neighborhood_query
        try:
            result = neighborhood_query(dataset_dir, body)
        except ValueError as exc:
            return self._json({"status": "error", "error": str(exc)}, 400)
        if isinstance(result, dict) and result.get("status") == "error":
            return self._json(result, 400)
        return self._json(result)

    # ---- community tools (backend/plugins.py, PLUGINS.md) --------------------

    def _plugin_error(self, exc):
        """A PluginError as the {status, code, message} shape these routes share.

        Factored out for the same reason _dataset_dir_or_error is: the routes
        have to agree on which refusals are 404 and which are 400, and
        agreement by copy-paste lasts until someone edits one of them. Only a
        missing THING — an installed tool, a store tool, its card art, an
        install job — is a 404; every other refusal is about the request.
        """
        payload = {"status": "error", "code": exc.code, "message": exc.message}
        report = getattr(exc, "report", None)
        if report is not None:
            # A refused install carries the gates, so the panel can name the
            # check that failed instead of saying "validation failed".
            payload["report"] = report
        missing = ("unknown_plugin", "no_preview", "not_in_registry", "unknown_job")
        return self._json(payload, 404 if exc.code in missing else 400)

    def _query_value(self, key: str) -> str:
        from urllib.parse import parse_qs, urlparse
        return (parse_qs(urlparse(self.path).query).get(key) or [""])[0]

    def _handle_plugins_list(self):
        """GET /api/plugins?dataset=<name> → {plugins:[…], registry_url}.

        Each entry is the normalised manifest plus `installed_at`, `source`,
        `mode`, `language` and `has_preview`; with a dataset named, also
        `available` and the sentence explaining why not. Unavailable tools are
        still listed — a tool hidden because the dataset you happen to have
        open lacks cell types is a tool you can never discover.
        """
        from backend.plugin_api import PluginError
        from backend.plugins import list_plugins, registry_url

        name = _alias(self._query_value("dataset"))
        meta = None
        if name:
            dataset_dir, err = self._dataset_dir_or_error({"dataset": name})
            if err:
                return err
            from backend.diffexp import _load_meta
            try:
                meta = _load_meta(dataset_dir)
            except (OSError, ValueError) as exc:
                return self._json({"error": f"dataset {name!r} has no readable "
                                            f"meta.json ({exc})"}, 400)
        try:
            return self._json({"plugins": list_plugins(meta), "registry_url": registry_url()})
        except PluginError as exc:
            return self._plugin_error(exc)

    def _handle_plugins_system(self):
        """GET /api/plugins/system → {gpu, gpu_name, pixi, pixi_version,
        shared_available, shared_reason, platform}: what the install dialog
        and the device switch need to know about this machine."""
        from backend.plugins import system_info
        return self._json(system_info())

    def _handle_plugin_source(self):
        """GET /api/plugins/source?id=<id> → {status, manifest, files:[{name, code}]}.

        A tool is arbitrary code that runs with this server's privileges, so
        the only real protection is a person reading it first — which only
        happens if reading it is one click.
        """
        from backend.plugin_api import PluginError
        from backend.plugins import read_source

        try:
            return self._json({"status": "ok", **read_source(self._query_value("id"))})
        except PluginError as exc:
            return self._plugin_error(exc)

    def _handle_plugin_preview(self):
        """GET /api/plugins/preview?id=<id> → that tool's own preview.svg.

        Served from the install, so a card needs no store to be reachable.
        An <img src> already makes script inside an SVG inert, but this URL can
        be opened directly, and then it is a document on the VIEWER's origin —
        the origin that owns every dataset route on this server. Nothing
        sanitises these bytes anywhere in the pipeline; the CSP is the whole
        defence.
        """
        from backend.plugin_api import PluginError
        from backend.plugins import read_preview

        try:
            data = read_preview(self._query_value("id"))
        except PluginError as exc:
            return self._plugin_error(exc)
        # no-store, not a max-age: reinstalling a tool rewrites these bytes at
        # the SAME URL (the install keeps the id), so unlike a pyramid tile the
        # URL is not a content identity and there is no ?v= to pin it with. A
        # card is drawn once per Tools render, not a hundred times a zoom step.
        self._svg_reply(data, "no-store")

    def _handle_plugin_store_preview(self):
        """GET /api/plugins/store/preview?id=<id> → a store tool's preview.svg.

        The card art of a tool that is NOT installed, which the Tools tab's
        store shows. The host fetches it from the registry and caches it
        (backend/plugins.py store_preview), so the page never talks to the
        registry itself. Served exactly as an installed tool's art is, because
        it is the same stranger's SVG. Here a max-age is safe where it is not
        above: the page asks with the tool's version and the store's refresh
        count in the URL (`&v=`, `&r=`), so a new release or a refresh is a new
        URL.
        """
        from backend.plugin_api import PluginError
        from backend.plugins import PREVIEW_TTL_S, store_preview

        try:
            data = store_preview(self._query_value("id"))
        except PluginError as exc:
            return self._plugin_error(exc)
        self._svg_reply(data, f"private, max-age={PREVIEW_TTL_S}")

    def _svg_reply(self, data: bytes, cache: str):
        """A tool's own SVG card art, answered the one way it may be.

        An <img src> already makes script inside an SVG inert, but either URL
        can be opened directly, and then it is a document on the VIEWER's
        origin. Nothing sanitises these bytes anywhere in the pipeline; this
        CSP is the whole defence, which is why both preview routes come here.
        """
        self.send_response(200)
        self.send_header("Content-Type", "image/svg+xml")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Content-Security-Policy",
                         "default-src 'none'; style-src 'unsafe-inline'")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cache-Control", cache)
        self.end_headers()
        if not self._head_only:
            self.wfile.write(data)

    def _handle_plugin_store(self):
        """GET /api/plugins/store[?fresh=1] → {status, registry_url, tools, placeholders}.

        The online store is the public registry's index.json, fetched here
        rather than by the page so that the browser stays same-origin and the
        index is fetched once for every tab. Each tool is the index's entry
        plus `installed_version` (null when it is not installed here).
        `fresh=1` is the store's refresh button: the index is read now, past
        the five minutes it is otherwise reused for.
        """
        from backend.plugin_api import PluginError
        from backend.plugins import store_listing

        try:
            fresh = self._query_value("fresh") in ("1", "true")
            return self._json({"status": "ok", **store_listing(fresh=fresh)})
        except PluginError as exc:
            return self._plugin_error(exc)

    def _handle_pathways(self, op):
        """GET /api/pathways/{search,genes,aliases} — see backend/pathways.py.

          search?source=reactome|go&q=…                       → {results: [{id, name}], release}
          genes?source=…&id=…&species=human|mouse&evidence=curated|all
                                                              → that pathway's genes, in that species
          aliases?dataset=<name>&species=…                    → the dataset's gene names against
                                                                the current symbols pathways use

        Reactome and GO are fetched here rather than by the page, like the tool
        store's index: the browser stays same-origin and one cache serves every
        tab. A refusal is 400, a service that cannot be reached 503, a bad
        answer from one 502 — each with a sentence the panel shows as it is.
        """
        from backend.pathways import PathwayError, aliases, genes, search

        v = self._query_value
        try:
            if op == "search":
                return self._json(search(v("source"), v("q")))
            if op == "genes":
                return self._json(genes(v("source"), v("id"), v("species"),
                                        v("evidence") or "curated"))
            name = v("dataset")
            if not name or not _is_safe_dataset_name(name):
                return self._json({"status": "error", "code": "bad_request",
                                   "error": "Missing or unsafe 'dataset'."}, 400)
            dataset_dir = os.path.join(DATASETS_DIR, name)
            if not os.path.isdir(dataset_dir):
                return self._json({"status": "error", "code": "not_found",
                                   "error": f"dataset {name!r} not found"}, 404)
            return self._json(aliases(dataset_dir, v("species")))
        except PathwayError as exc:
            return self._json(exc.result(), exc.status)

    def _handle_expression_norm(self):
        """POST /api/expression/norm {dataset, atlas_composition?}
        → backend.expression.norm_stats: each cell's CP10K scale and each gene's
        mean log1p(CP10K) — what the browser needs to put expression on the one
        analysis scale (pathway score, Compare, marker means, gene colours). An
        atlas is bound to the composition it shows, so the scale is in the
        browser's cell order; the means are over every cell of the sections it
        shows (atlas.statistics_meta), whatever level of detail it draws them
        at. A matrix of scaled values is refused (400).
        """
        body = self._read_json() or {}
        dataset_dir, err = self._dataset_dir_or_error(body)
        if err:
            return err
        from backend.atlas import statistics_meta
        from backend.expression import NormError, norm_stats
        try:
            with open(os.path.join(dataset_dir, "meta.json"), encoding="utf-8") as fh:
                meta = json.load(fh)
        except (OSError, ValueError) as exc:
            return self._json({"status": "error", "code": "bad_dataset",
                               "error": f"The dataset's meta.json could not be read ({exc})."}, 500)
        try:
            stats = statistics_meta(meta, body)
        except ValueError as exc:
            return self._json({"status": "error", "code": "bad_composition", "error": str(exc)}, 400)
        meta = self._apply_atlas_composition(meta, body)
        try:
            return self._json(norm_stats(dataset_dir, meta, means_meta=stats))
        except NormError as exc:
            return self._json(exc.result(), exc.status)

    def _handle_niche_counts(self):
        """POST /api/niche_counts {dataset, field, atlas_composition?}
        → backend.nicheenrichment.niche_counts: the joint counts of the niche
        column `field` and the cell types, per section, over every cell of the
        sections the request shows (atlas.statistics_meta) — what the Niche
        Enrichment panel takes its observed and expected counts from. A column
        the dataset does not have, or a dataset without cell types, is refused
        (400) with a sentence.
        """
        body = self._read_json()
        if body is None:
            return self._json({"status": "error", "code": "bad_request",
                               "error": "malformed JSON body"}, 400)
        dataset_dir, err = self._dataset_dir_or_error(body)
        if err:
            return err
        from backend.atlas import statistics_meta
        from backend.nicheenrichment import NicheCountsError, niche_counts
        try:
            with open(os.path.join(dataset_dir, "meta.json"), encoding="utf-8") as fh:
                meta = json.load(fh)
        except (OSError, ValueError) as exc:
            return self._json({"status": "error", "code": "bad_dataset",
                               "error": f"The dataset's meta.json could not be read ({exc})."}, 500)
        try:
            meta = statistics_meta(meta, body)
        except ValueError as exc:
            return self._json({"status": "error", "code": "bad_composition", "error": str(exc)}, 400)
        try:
            return self._json(niche_counts(dataset_dir, meta, body.get("field")))
        except NicheCountsError as exc:
            return self._json(exc.result(), exc.status)

    def _handle_plugin_store_readme(self):
        """GET /api/plugins/store/readme?id=<id> → {status, readme}.

        A store tool's README, so a tool can be read about before it is
        installed. Author-controlled text, carried as JSON data and never as
        markup; the client must render it as text.
        """
        from backend.plugin_api import PluginError
        from backend.plugins import store_readme

        try:
            return self._json({"status": "ok", "readme": store_readme(self._query_value("id"))})
        except PluginError as exc:
            return self._plugin_error(exc)

    def _handle_plugin_install_check(self):
        """POST /api/plugins/install/check {source:{id}|{bundle_b64, filename}, mode:"shared"}
              → {status, consistent, changes:[{name, before, after}], error}

        Asked before a tool is installed into PointillViz's own environment.
        Inconsistent (a failed solve, or a package PointillViz has would
        change or go) is what the install dialog warns about; a tool that only
        adds packages is consistent.
        """
        body = self._read_json()
        if not isinstance(body, dict):
            return self._json({"status": "error", "code": "bad_request",
                               "message": "The request body is not a JSON object."}, 400)
        from backend.plugin_api import PluginError
        from backend.plugins import check_shared_install
        try:
            source = body.get("source")
            if not isinstance(source, dict):
                raise PluginError("no_bundle", "Send a source: {id} or {bundle_b64, filename}.")
            return self._json({"status": "ok", **check_shared_install(source)})
        except PluginError as exc:
            return self._plugin_error(exc)

    def _handle_plugin_install(self):
        """POST /api/plugins/install {source:{id}|{bundle_b64, filename}, mode:"own"|"shared"}
              → {status, job}

        Starts a background job and answers at once: downloading the bundle,
        building its environment and running the gates can take minutes. The
        job's progress and outcome are at /api/plugins/jobs?id=<job>.
        """
        body = self._read_json()
        if not isinstance(body, dict):
            return self._json({"status": "error", "code": "bad_request",
                               "message": "The request body is not a JSON object."}, 400)
        from backend.plugin_api import PluginError
        from backend.plugins import start_install
        try:
            return self._json({"status": "ok",
                               "job": start_install(body.get("source"), body.get("mode") or "own")})
        except PluginError as exc:
            return self._plugin_error(exc)

    def _handle_plugin_job(self):
        """GET /api/plugins/jobs?id=<job> → {status: "running"|"done"|"error",
        stage: "download"|"environment"|"gates"|"done", log, manifest?, report?,
        error?: {code, message}}."""
        from backend.plugin_api import PluginError
        from backend.plugins import job
        try:
            return self._json(job(self._query_value("id")))
        except PluginError as exc:
            return self._plugin_error(exc)

    def _handle_plugin_run(self):
        """POST /api/plugins/run {dataset, plugin_id, params, subset?, section_filter?,
                                  atlas_composition?, selection_geometry?,
                                  sweep?: {param, from?, to?, steps?},
                                  device?: "cpu"|"gpu", run_id?}
              → {status:"ok", result, logs, seconds, tool_seconds,
                 composition?, subset_size?}

        With `sweep`, `result` is {"sweep": {param, values, steps}} — the tool
        at every value of its declared sweep parameter, from one subprocess.

        On an atlas, `subset` and `section_filter` are positions in the
        composition the viewer has composed (`atlas_composition`: the sections
        it shows, at its level of detail). The tool reads every cell of those
        sections (plugins.full_detail_scope): the subset moves to the same
        cells there, and with `selection_geometry` (the selection's outline
        in viewer coordinates) the cells the viewer did not draw inside it
        join the subset. The reply's `composition` is what the tool read, the
        same sections with every row of each, and every per-cell array in the
        result is indexed by it; each section's drawn rows are the first rows
        of its rows there. Without `atlas_composition` the tool reads every
        section.

        The tool runs in a subprocess, in the environment it was installed
        with, until it finishes or /api/plugins/cancel stops it by `run_id`;
        there is no time limit. Every failure that belongs to the tool — a
        crash, a refused input, a cancel — comes back 400 with a code, because
        none of them is this server malfunctioning.
        """
        body = self._read_json()
        if not isinstance(body, dict):
            return self._json({"status": "error", "code": "bad_request",
                               "message": "The request body is not valid JSON."}, 400)
        dataset_dir, err = self._dataset_dir_or_error(body)
        if err:
            return err
        run_id = body.get("run_id")
        if run_id is not None and not (isinstance(run_id, str) and 0 < len(run_id) <= 128):
            return self._json({"status": "error", "code": "bad_request",
                               "message": "run_id must be a string of 1 to 128 characters."}, 400)
        composition = body.get("atlas_composition")
        if composition is not None:
            from backend.view_context import validate_composition_list
            try:
                composition = validate_composition_list(composition)
            except ValueError:
                return self._json({"status": "error", "code": "bad_request",
                                   "message": "atlas_composition is malformed."}, 400)
        from backend.plugin_api import PluginError
        from backend.plugins import full_detail_scope, run_plugin
        subset = body.get("subset")
        if composition is not None:
            try:
                read = full_detail_scope(dataset_dir, composition, subset,
                                         body.get("selection_geometry"))
            except (OSError, ValueError) as exc:
                return self._json({"status": "error", "code": "bad_request",
                                   "message": str(exc)}, 400)
            composition, subset = read["composition"], read["subset"]
        try:
            out = run_plugin(dataset_dir, body.get("plugin_id") or "",
                             body.get("params") or {},
                             subset=subset,
                             section_filter=body.get("section_filter"),
                             atlas_composition=composition,
                             sweep=body.get("sweep"),
                             device=body.get("device") or "cpu",
                             run_id=run_id)
        except PluginError as exc:
            return self._plugin_error(exc)
        except (TypeError, ValueError) as exc:
            return self._json({"status": "error", "code": "bad_request",
                               "message": str(exc)}, 400)
        if composition is not None and out.get("status") == "ok":
            out["composition"] = [{"section_id": c["section_id"], "count": int(c["count"])}
                                  for c in composition]
            if subset is not None:
                out["subset_size"] = len(subset)
        return self._json(out, 200 if out.get("status") == "ok" else 400)

    def _handle_plugin_cancel(self):
        """POST /api/plugins/cancel {run_id} → {status:"ok", cancelled}.

        Kills the run's whole process group; its /api/plugins/run request then
        answers with the code `cancelled`. `cancelled` is false when nothing
        was running under that id, for instance because it had just finished.
        """
        body = self._read_json()
        run_id = body.get("run_id") if isinstance(body, dict) else None
        if not isinstance(run_id, str) or not run_id:
            return self._json({"status": "error", "code": "bad_request",
                               "message": "Send the run_id the run was started with."}, 400)
        from backend.plugins import cancel
        return self._json({"status": "ok", "cancelled": cancel(run_id)})

    def _handle_plugin_uninstall(self):
        """POST /api/plugins/uninstall {id} → {status:"ok"}."""
        body = self._read_json() or {}
        from backend.plugin_api import PluginError
        from backend.plugins import uninstall
        try:
            uninstall(str(body.get("id") or ""))
        except PluginError as exc:
            return self._plugin_error(exc)
        except OSError as exc:
            return self._json({"status": "error", "code": "uninstall_failed",
                               "message": f"Could not remove the tool: {exc}"}, 500)
        return self._json({"status": "ok"})

    def _handle_plugin_validate(self):
        """POST /api/plugins/validate {id} → {status:"ok", report}.

        Re-runs the gates against an already-installed tool, in the
        environment it runs in. Worth having separately from install because
        the environment, the SDK and the fixture can all have moved since the
        day it was installed.
        """
        body = self._read_json() or {}
        from backend.plugin_api import PluginError
        from backend.plugins import validate_plugin
        try:
            report = validate_plugin(str(body.get("id") or ""))
            return self._json({"status": "ok", "report": report})
        except PluginError as exc:
            return self._plugin_error(exc)

    # ---- delete --------------------------------------------------------------

    def _handle_delete_dataset(self, name: str):
        if not _is_safe_dataset_name(name):
            return self._json({"error": f"unsafe dataset name {name!r}"}, 400)
        folder = os.path.join(DATASETS_DIR, name)
        listed = _manifest_has(name)
        # A manifest entry whose folder is gone is precisely the state that
        # needs clearing: the home page keeps offering the dataset and every
        # card 404s on its meta.json, so a missing folder is no reason to
        # refuse. Only a name that is in NEITHER place is genuinely "not found".
        if not os.path.isdir(folder) and not listed:
            return self._json({"error": f"dataset {name!r} not found"}, 404)
        held = _claim_dataset(name, "delete", "it is being deleted")
        if held is not None:
            return self._json(_busy_error(held), 409)

        doomed = None
        try:
            with _MANIFEST_LOCK:
                # Out of the way under the lock, removed after it: removing a
                # multi-GB dataset takes seconds to minutes, and every listing
                # that adopts a folder, every commit and every rename waits for
                # this lock. The hidden name is in no listing, is no dataset
                # name (_is_safe_dataset_name) and is swept when the server
                # starts, if it stops first.
                if os.path.isdir(folder):
                    doomed = os.path.join(DATASETS_DIR, f".deleting-{uuid.uuid4().hex[:12]}")
                    os.rename(folder, doomed)
                # Re-read manifest fresh and drop this entry.
                manifest_path = os.path.join(DATASETS_DIR, "manifest.json")
                by_name: dict[str, dict] = {}
                if os.path.exists(manifest_path):
                    try:
                        raw = json.load(open(manifest_path))
                        for e in raw.get("datasets", []):
                            if e.get("name") and e.get("name") != name:
                                by_name[e["name"]] = e
                    except Exception:
                        pass
                _write_manifest(by_name)
        finally:
            _release_dataset(name)
        if doomed:
            _remove_doomed(doomed)

        # Drop the per-dataset lock so we don't leak it on subsequent
        # same-named uploads.
        with _DATASET_LOCKS_GUARD:
            _DATASET_LOCKS.pop(name, None)
        # Old names that led here lead nowhere now, and must not lead to a new
        # dataset given this name later; nor may this folder's cached trees.
        datasetrename.forget_aliases_to(name)
        _forget_folder_caches(folder)

        return self._json({"status": "ok", "deleted": name})

    # ---- rename (backend/datasetrename.py) ----------------------------------

    def _handle_rename_dataset(self, name: str):
        """POST /api/datasets/<name>/rename {title}
              → 200 {status:"ok", old, name, title}
              → 400 {error, reason:"invalid"}   a title (or the id made from it) refused
              → 404 {error, reason:"missing"}   no dataset of that name
              → 409 {error, reason:"taken"}     another dataset has the id
              → 409 {error, reason:"busy"}      a change, a job or a request is at work on it

        Folder, meta.json, manifest entry and the files derived from them in one
        step, or nothing (datasetrename.rename_dataset). <name> is the name the
        dataset has now, never an alias. Afterwards the old name answers as the
        new one for the rest of this run."""
        if not _is_safe_dataset_name(name):
            return self._json({"error": f"unsafe dataset name {name!r}", "reason": "invalid"}, 400)
        body = self._read_json()
        # A "dataset" in this body names nothing this route works on, and a use
        # counted for it would make the rename refuse itself.
        self._end_dataset_uses()
        title = body.get("title") if isinstance(body, dict) else None
        try:
            new_id = datasetrename.new_id_for(title)      # refused before anything is held
        except datasetrename.RenameError as exc:
            return self._json({"error": str(exc), "reason": exc.reason}, exc.status)

        # The home Showcase may be drawing this dataset (an atlas takes a
        # while, typically right after an attach changed it): that build is
        # waited for rather than refused, before the dataset is claimed, so its
        # own requests go on meanwhile. From the first look on it is out of the
        # Showcase's queue, so no new build of it starts in the folder about to
        # move; it is queued again at the end, under the name the folder has then.
        wanted, deadline = None, time.monotonic() + _RENAME_PLINTH_WAIT_S
        with _PLINTH_WAKE:
            while True:
                wanted = _PLINTH_WANTED.pop(name, None) or wanted
                if name not in _PLINTH_RUNNING or time.monotonic() >= deadline:
                    break
                _PLINTH_WAKE.wait(0.25)

        out = None
        try:
            held = _claim_dataset(name, "rename", "it is being renamed")
            if held is None:
                # The claim stops new requests (they wait for it); the ones
                # already working, and the jobs that outlive their request,
                # refuse it.
                with _DATASET_BUSY_LOCK:
                    users = _DATASET_USERS.get(name, 0)
                    # An import still running under the new name (claimed before
                    # its folder exists, when it does not reserve one) would write
                    # into the renamed dataset's folder.
                    importing = any(n.lower() == new_id.lower() and n != name
                                    for n in _DATASET_BUSY)
                if importing:
                    _release_rename(name)
                    return self._json({"error": "An import is still writing a dataset under "
                                                "that name. Choose another name, or try again "
                                                "when it has finished.", "reason": "taken"}, 409)
                why = "an analysis or a tool is running on it" if users else _jobs_on(name)
                if why:
                    _release_rename(name)
                    held = {"reason": why}
            if held is not None:
                return self._json(_busy_error(held), 409)
            try:
                # The Showcase worker takes its next dataset under this lock, so
                # holding it keeps a build from starting while the folder moves
                # (plinth.build would make the old folder again for its staging).
                # Milliseconds; nothing that holds a commit lock waits for it.
                with _PLINTH_LOCK:
                    drawing = name in _PLINTH_RUNNING     # the wait above ran out
                    if not drawing:
                        wanted = _PLINTH_WANTED.pop(name, None) or wanted
                        out = datasetrename.rename_dataset(
                            DATASETS_DIR, name, title, lock=_commit_lock(name),
                            log=lambda line: print(f"  [rename] {line}", flush=True))
                        if out["name"] != name:
                            _PLINTH_FAILED.pop(name, None)
                if drawing:
                    return self._json(_busy_error({"reason": "its picture for the home page "
                                                             "is being drawn"}), 409)
                if out["name"] != name:
                    datasetrename.add_alias(name, out["name"])     # before the claim goes
                    _rekey_after_rename(name, out["name"])
                    _forget_folder_caches(os.path.join(DATASETS_DIR, name))
                    _rename_in_assistant(name, out["name"])
            except datasetrename.RenameError as exc:
                return self._json({"error": str(exc), "reason": exc.reason}, exc.status)
            except OSError as exc:
                sys.stderr.write(traceback.format_exc())
                return self._json({"error": f"The dataset could not be renamed "
                                            f"({exc.strerror or exc})."}, 500)
            finally:
                _release_rename(name)
        finally:
            if wanted is not None:
                with _PLINTH_WAKE:
                    _PLINTH_WANTED[out["name"] if out else name] = wanted
                    _PLINTH_WAKE.notify_all()
        return self._json({"status": "ok", **out})

    # ---- meta patch ----------------------------------------------------------

    def _handle_meta_patch(self, name: str):
        if not _is_safe_dataset_name(name):
            return self._json({"error": f"unsafe dataset name {name!r}"}, 400)
        folder = os.path.join(DATASETS_DIR, name)
        meta_path = os.path.join(folder, "meta.json")
        if not os.path.isfile(meta_path):
            return self._json({"error": f"dataset {name!r} not found"}, 404)

        body = self._read_json() or {}
        applied: dict[str, object] = {}

        lock = _dataset_lock(name)
        with lock:
            try:
                meta = json.load(open(meta_path))
            except Exception as exc:
                return self._json({"error": f"meta.json unreadable: {exc}"}, 500)

            # --- cell_type_colors merge ---
            ctc = body.get("cell_type_colors")
            if isinstance(ctc, dict) and ctc:
                bad = [k for k, v in ctc.items()
                       if not (isinstance(v, str) and _HEX_COLOR_RE.match(v))]
                if bad:
                    return self._json(
                        {"error": f"invalid hex color(s) for: {bad}"}, 400)
                meta.setdefault("cell_type_colors", {})
                meta["cell_type_colors"].update(ctc)
                # Also mirror into the extra_categorical entry for cell types,
                # so the legend / paint engine stay in sync.
                ct_entry = self._find_cell_type_cat(meta)
                if ct_entry is not None:
                    ct_entry.setdefault("colors", {})
                    ct_entry["colors"].update(ctc)
                applied["cell_type_colors"] = list(ctc.keys())

            # --- cell_type_labels rename (re-label levels) ---
            ctl = body.get("cell_type_labels")
            renamed_cts: list[tuple[str, str]] = []
            if isinstance(ctl, dict) and ctl:
                cell_types = meta.get("cell_types") or []
                ct_colors = meta.setdefault("cell_type_colors", {})
                ct_entry = self._find_cell_type_cat(meta)
                for old, new in ctl.items():
                    if not isinstance(new, str) or not new:
                        return self._json(
                            {"error": f"invalid new label for {old!r}"}, 400)
                    if old in cell_types:
                        cell_types[cell_types.index(old)] = new
                        renamed_cts.append((old, new))
                    if old in ct_colors:
                        ct_colors[new] = ct_colors.pop(old)
                    if ct_entry is not None:
                        levels = ct_entry.get("levels") or []
                        if old in levels:
                            levels[levels.index(old)] = new
                        colors_map = ct_entry.get("colors") or {}
                        if old in colors_map:
                            colors_map[new] = colors_map.pop(old)
                if renamed_cts:
                    applied["cell_type_labels"] = [
                        {"from": o, "to": n} for o, n in renamed_cts]

            # --- extra_categorical patches ---
            ec_patches = body.get("extra_categorical") or []
            ec_applied: list[dict] = []
            if ec_patches:
                if not isinstance(ec_patches, list):
                    return self._json(
                        {"error": "extra_categorical must be a list"}, 400)
                ec_entries = meta.get("extra_categorical") or []
                by_ec_name = {e["name"]: e for e in ec_entries if e.get("name")}
                for patch in ec_patches:
                    pname = patch.get("name")
                    if not pname or pname not in by_ec_name:
                        continue
                    entry = by_ec_name[pname]
                    sub_applied: dict[str, object] = {"name": pname}
                    # Colors merge
                    colors = patch.get("colors")
                    if isinstance(colors, dict) and colors:
                        bad = [k for k, v in colors.items()
                               if not (isinstance(v, str) and _HEX_COLOR_RE.match(v))]
                        if bad:
                            return self._json(
                                {"error": f"invalid hex color(s) for {pname}: {bad}"},
                                400)
                        entry.setdefault("colors", {})
                        entry["colors"].update(colors)
                        sub_applied["colors"] = list(colors.keys())
                    # Label rename
                    labels = patch.get("labels")
                    if isinstance(labels, dict) and labels:
                        levels = entry.get("levels") or []
                        cmap = entry.setdefault("colors", {})
                        renamed: list[dict] = []
                        for old, new in labels.items():
                            if not isinstance(new, str) or not new:
                                return self._json(
                                    {"error": f"invalid label for {pname}.{old!r}"},
                                    400)
                            if old in levels:
                                levels[levels.index(old)] = new
                                renamed.append({"from": old, "to": new})
                            if old in cmap:
                                cmap[new] = cmap.pop(old)
                        if renamed:
                            sub_applied["labels"] = renamed
                    if len(sub_applied) > 1:
                        ec_applied.append(sub_applied)
                if ec_applied:
                    applied["extra_categorical"] = ec_applied

            # --- obsm_channels rename ---
            obsm_patches = body.get("obsm_channels") or []
            obsm_applied: list[dict] = []
            if obsm_patches:
                if not isinstance(obsm_patches, list):
                    return self._json(
                        {"error": "obsm_channels must be a list"}, 400)
                # meta.obsm_matrices currently stores {name, label?, n_channels,
                # file_size} only — the channels themselves live in
                # obsm_<safe>_index.json.
                obsm_by_name = {m["name"]: m
                                 for m in (meta.get("obsm_matrices") or [])
                                 if isinstance(m, dict) and m.get("name")}
                for patch in obsm_patches:
                    pname = patch.get("name")
                    labels = patch.get("labels")
                    if not pname or not isinstance(labels, dict) or not labels:
                        continue
                    safe = re.sub(r"[^A-Za-z0-9_.-]+", "_", pname).strip("_")
                    idx_path = os.path.join(folder, f"obsm_{safe}_index.json")
                    if not os.path.isfile(idx_path):
                        continue
                    try:
                        obsm_idx = json.load(open(idx_path))
                    except Exception:
                        continue
                    chans = obsm_idx.get("channels") or []
                    renamed: list[dict] = []
                    for old, new in labels.items():
                        if not isinstance(new, str) or not new:
                            return self._json(
                                {"error": f"invalid channel label for {pname}.{old!r}"},
                                400)
                        if old in chans:
                            chans[chans.index(old)] = new
                            renamed.append({"from": old, "to": new})
                    if renamed:
                        obsm_idx["channels"] = chans
                        _atomic_write_json(idx_path, obsm_idx)
                        # Mirror into meta if it carries channel names (currently
                        # it doesn't — but support it if a future writer adds them).
                        m_entry = obsm_by_name.get(pname)
                        if m_entry and isinstance(m_entry.get("channels"), list):
                            mchans = m_entry["channels"]
                            for r in renamed:
                                if r["from"] in mchans:
                                    mchans[mchans.index(r["from"])] = r["to"]
                        obsm_applied.append({"name": pname, "labels": renamed})
                if obsm_applied:
                    applied["obsm_channels"] = obsm_applied

            # --- hierarchy levels (labels / colours of a coarser level) ---
            # Only levels that carry their OWN labels — the cell-type parents.
            # A niche level points at its niche field, which the
            # extra_categorical patch above already edits. Labels are renamed
            # in place: the parents arrays index them, so no remap is needed.
            h_patches = body.get("hierarchies") or []
            h_applied: list[dict] = []
            if h_patches:
                if not isinstance(h_patches, list):
                    return self._json({"error": "hierarchies must be a list"}, 400)
                hmeta = meta.get("hierarchies") or {}
                for patch in h_patches:
                    kind, k = patch.get("kind"), patch.get("level")
                    levels = (hmeta.get(kind) or {}).get("levels") or []
                    if not isinstance(k, int) or not (0 <= k < len(levels)):
                        continue
                    lvl = levels[k]
                    if not isinstance(lvl.get("labels"), list):
                        continue
                    sub_applied: dict[str, object] = {"kind": kind, "level": k}
                    colors = patch.get("colors")
                    if isinstance(colors, dict) and colors:
                        bad = [c for c, v in colors.items()
                               if not (isinstance(v, str) and _HEX_COLOR_RE.match(v))]
                        if bad:
                            return self._json(
                                {"error": f"invalid hex color(s) for {kind}[{k}]: {bad}"}, 400)
                        lvl.setdefault("colors", {}).update(colors)
                        sub_applied["colors"] = list(colors.keys())
                    labels = patch.get("labels")
                    if isinstance(labels, dict) and labels:
                        names, cmap = lvl["labels"], lvl.setdefault("colors", {})
                        renamed: list[dict] = []
                        for old, new in labels.items():
                            if not isinstance(new, str) or not new:
                                return self._json(
                                    {"error": f"invalid label for {kind}[{k}].{old!r}"}, 400)
                            if old in names:
                                names[names.index(old)] = new
                                renamed.append({"from": old, "to": new})
                            if old in cmap:
                                cmap[new] = cmap.pop(old)
                        if renamed:
                            sub_applied["labels"] = renamed
                    if len(sub_applied) > 2:
                        h_applied.append(sub_applied)
                if h_applied:
                    applied["hierarchies"] = h_applied

            # Persist meta.json atomically
            _atomic_write_json(meta_path, meta)

        return self._json({"status": "ok", "patched": applied})

    # ---- post-hoc layers (backend/posthoc.py) -------------------------------
    # The viewer's "+" beside Image, Boundaries and Transcripts. An attach checks
    # everything it can before a job exists (a 400 in one sentence), then runs as
    # a job (_run_attach_job) that holds the dataset's claim to its end.

    def _posthoc_dataset(self, name: str):
        """((folder, meta), None) for the dataset a post-hoc route names, or
        (None, response): 400 for an unsafe name, 404 for an unknown dataset. The
        folder is realpath-confined to datasets/, since an attach writes into it."""
        if not _is_safe_dataset_name(name):
            return None, self._json({"error": f"unsafe dataset name {name!r}"}, 400)
        folder = _dataset_folder_or_404(name)
        meta_path = os.path.join(folder, "meta.json") if folder else None
        if meta_path is None or not os.path.isfile(meta_path):
            return None, self._json({"error": f"dataset {name!r} not found"}, 404)
        try:
            with open(meta_path) as f:
                meta = json.load(f)
        except (OSError, ValueError) as exc:
            return None, self._json({"error": f"meta.json unreadable: {exc}"}, 500)
        return (folder, meta), None

    def _handle_dataset_layers(self, name: str):
        """GET /api/datasets/<name>/layers → backend.posthoc.describe(): the images,
        boundary kinds and transcripts it has, the sentence refusing more when there
        is one, and `busy` while a change to it runs."""
        found, err = self._posthoc_dataset(name)
        if err:
            return err
        from backend import posthoc
        with _ATTACH_JOBS_LOCK:
            _reap_attach_jobs(time.time())
        return self._json({**posthoc.describe(found[1], name), "busy": _attach_busy(name)})

    def _handle_attach(self, name: str):
        """POST /api/datasets/<name>/attach {layer: image | transcripts | boundaries,
        path, ...} → {status: "ok", job_id}; progress at GET /api/attach/job.

        Refused before a job exists: 404 for an unknown dataset; 501 for boundaries
        while backend/boundaryattach.py is missing; 400 for the dataset's refusal
        sentence, a path that names nothing, a scale or an offset that is no
        number, a column the table does not have, a boundaries kind that is empty
        or taken; 409 {reason: "busy"} while another change to the dataset runs.
        """
        found, err = self._posthoc_dataset(name)
        if err:
            return err
        folder, meta = found
        body = self._read_json()
        if not isinstance(body, dict):
            return self._json({"error": "malformed JSON body"}, 400)
        from backend import posthoc
        layer = body.get("layer")
        if layer not in posthoc.LAYERS:
            return self._json({"error": "The layer must be image, transcripts or boundaries."}, 400)
        if layer == "boundaries":
            try:
                from backend import boundaryattach  # noqa: F401
            except ImportError:
                return self._json({"error": "Adding boundaries is not available in this build."}, 501)
        why = posthoc.refusal(meta)
        if why:
            return self._json({"error": why}, 400)
        raw = body.get("path")
        raw = raw.strip() if isinstance(raw, str) else ""
        if not raw:
            return self._json({"error": "Give the path of the layer's file on the server."}, 400)
        try:
            path = (self._resolve_table_path({"path": raw}) if layer == "transcripts"
                    else self._resolve_raster_path(raw))
            args = posthoc.request_args(layer, meta, path, body)
        except (FileNotFoundError, posthoc.AttachError) as exc:
            return self._json({"error": posthoc.sentence(exc)}, 400)

        job_id = uuid.uuid4().hex[:12]
        held = _claim_dataset(name, "attach", _ATTACH_REASONS[layer], job_id)
        if held is not None:
            return self._json(_busy_error(held), 409)
        now = time.time()
        with _ATTACH_JOBS_LOCK:
            closing = _ATTACH_CLOSING
            if not closing:
                _reap_attach_jobs(now)
                waiting = any(j["finished_at"] is None for j in _ATTACH_JOBS.values())
                _ATTACH_JOBS[job_id] = {
                    "job_id": job_id, "dataset": name, "layer": layer, "status": "queued",
                    "pct": 0, "msg": "Waiting for another layer to finish" if waiting else "Starting",
                    "log": [], "warnings": [], "result": None, "error": None,
                    "cancellable": True, "cancel": False, "committing": False,
                    "started_at": now, "finished_at": None}
                _ATTACH_JOBS_BY_DATASET[name] = job_id
        if closing:
            _release_dataset(name, job_id)
            return self._json({"error": "PointillViz is closing, so the layer was not added."}, 503)
        try:
            threading.Thread(target=_run_attach_job, args=(job_id, name, folder, layer, path, args),
                             daemon=True, name=f"attach-{name[:32]}").start()
        except BaseException:
            # No worker will ever release the claim: without this the dataset
            # would stay busy until the server restarts.
            _release_dataset(name, job_id)
            _attach_update(job_id, status="error", msg="Failed", finished_at=time.time(),
                           error="The job could not be started.")
            raise
        return self._json({"status": "ok", "job_id": job_id})

    def _handle_attach_cancel(self):
        """POST /api/attach/cancel {job_id} → 200 {status: "ok", job_id, state:
        "cancelled"} for a job that is queued (it never starts) or building (its
        process group is killed; the job ends "error", msg "Cancelled"); 409
        {reason: "committing"} once the layer is being written into the dataset,
        409 {reason: "finished"}; 404 for an unknown job."""
        body = self._read_json()
        if not isinstance(body, dict):
            return self._json({"error": "malformed JSON body"}, 400)
        jid = body.get("job_id")
        state, queued = _cancel_attach(jid) if isinstance(jid, str) else ("unknown", None)
        if queued:
            _release_dataset(queued, jid)
        if state == "unknown":
            return self._json({"error": "unknown job"}, 404)
        if state == "finished":
            return self._json({"error": "This job has already finished.",
                               "reason": "finished"}, 409)
        if state == "committing":
            return self._json({"error": "The layer is being written into the dataset now and "
                                        "can no longer be stopped.", "reason": "committing"}, 409)
        return self._json({"status": "ok", "job_id": jid, "state": "cancelled"})

    def _handle_attach_job(self):
        """GET /api/attach/job?id=<job> | ?dataset=<name> (that dataset's latest job)
        → {job_id, dataset, layer, status: queued | running | done | error, pct,
        msg, log, warnings, result: {summary} | null, error, cancellable}; 404 for an
        unknown or reaped job. On "done" the client re-reads meta.json, where the
        layer is."""
        jid, name = self._query_value("id"), _alias(self._query_value("dataset"))
        with _ATTACH_JOBS_LOCK:
            _reap_attach_jobs(time.time())
            job = _ATTACH_JOBS.get(jid or _ATTACH_JOBS_BY_DATASET.get(name, ""))
            snap = ({k: (list(job[k]) if isinstance(job[k], list) else job[k])
                     for k in _ATTACH_JOB_KEYS} if job else None)
        if snap is None:
            return self._json({"error": "unknown job"}, 404)
        return self._json(snap)

    def _handle_inspect_boundaries(self, name: str):
        """POST /api/datasets/<name>/inspect_boundaries {path, label_image?, shapes?,
        h5ad_kind?, link?, scale?, offset?} → backend.boundaryattach.inspect(): what
        a boundaries file would attach as, judged against this dataset's cells.
        400 in one sentence for what cannot be used; 501 while that module is missing."""
        found, err = self._posthoc_dataset(name)
        if err:
            return err
        folder, meta = found
        body = self._read_json()
        if not isinstance(body, dict):
            return self._json({"error": "malformed JSON body"}, 400)
        try:
            from backend import boundaryattach
        except ImportError:
            return self._json({"error": "Adding boundaries is not available in this build."}, 501)
        from backend import posthoc
        why = posthoc.refusal(meta)
        if why:
            return self._json({"error": why}, 400)
        raw = body.get("path")
        raw = raw.strip() if isinstance(raw, str) else ""
        if not raw:
            return self._json({"error": "Give the path of the boundaries file on the server."}, 400)
        try:
            return self._json(boundaryattach.inspect(
                folder, self._resolve_raster_path(raw),
                label_image=body.get("label_image") or None, shapes=body.get("shapes") or None,
                h5ad_kind=body.get("h5ad_kind") or None, link=body.get("link") or None,
                scale=posthoc.check_scale(body.get("scale")),
                offset=posthoc.check_offset(body.get("offset"))))
        except (FileNotFoundError, posthoc.AttachError, boundaryattach.BoundaryAttachError) as exc:
            return self._json({"error": posthoc.sentence(exc)}, 400)

    def _handle_thumbnail_upload(self, name: str):
        """POST /api/datasets/<name>/thumbnail — replace thumbnail.png with a
        real Spatial Viewer capture. Body is the raw PNG bytes; the base capture
        angle comes from ?base_angle=<0|90|180|270>.

        Strictly preview-only: validates the name + path containment, accepts
        PNG only, enforces a payload ceiling and exact 640×400 dimensions,
        writes a temp file inside the dataset dir, atomically replaces
        thumbnail.png, and records source/base_angle in the thumbnail.json
        sidecar. NEVER touches cells.bin, coordinates, gene matrices,
        annotations, or meta.json."""
        if not _is_safe_dataset_name(name):
            return self._json({"error": f"unsafe dataset name {name!r}"}, 400)
        folder = os.path.join(DATASETS_DIR, name)
        if not os.path.isdir(folder):
            return self._json({"error": f"dataset {name!r} not found"}, 404)

        # base_angle from the query string (default 0), constrained to the four
        # legal 2D presentation angles.
        try:
            qs = self.path.split("?", 1)[1] if "?" in self.path else ""
        except IndexError:
            qs = ""
        base_angle = 0
        m = re.search(r"(?:^|&)base_angle=(\d+)", qs)
        if m and int(m.group(1)) in (0, 90, 180, 270):
            base_angle = int(m.group(1))

        # Content-type + size guards BEFORE reading the body.
        ctype = (self.headers.get("Content-Type", "") or "").split(";")[0].strip().lower()
        if ctype != "image/png":
            return self._json({"error": "expected Content-Type image/png"}, 415)
        try:
            length = int(self.headers.get("Content-Length", "0") or "0")
        except ValueError:
            length = 0
        if length <= 0:
            return self._json({"error": "empty body"}, 400)
        if length > _THUMBNAIL_MAX_BYTES:
            return self._json({"error": "payload too large"}, 413)

        data = self.rfile.read(length)
        if not data or len(data) < 24:
            return self._json({"error": "empty or truncated PNG"}, 400)
        dims = _png_dimensions(data)
        if dims is None:
            return self._json({"error": "not a valid PNG"}, 400)
        if dims != (_THUMBNAIL_W, _THUMBNAIL_H):
            return self._json(
                {"error": f"expected {_THUMBNAIL_W}x{_THUMBNAIL_H}, got {dims[0]}x{dims[1]}"}, 400)

        png_path = os.path.join(folder, "thumbnail.png")
        json_path = os.path.join(folder, "thumbnail.json")
        lock = _dataset_lock(name)
        with lock:
            tmp = None
            try:
                fd, tmp = tempfile.mkstemp(prefix=".thumb_", suffix=".png", dir=folder)
                with os.fdopen(fd, "wb") as f:
                    f.write(data)
                    f.flush()
                    os.fsync(f.fileno())
                # Re-validate the temp file from disk before committing.
                with open(tmp, "rb") as f:
                    head = f.read(24)
                if _png_dimensions(head) != (_THUMBNAIL_W, _THUMBNAIL_H):
                    raise ValueError("temp PNG failed re-validation")
                os.replace(tmp, png_path)           # atomic
                tmp = None
                _atomic_write_json(json_path, {
                    "source": "viewer_capture", "base_angle": base_angle,
                })
            except Exception as exc:
                if tmp and os.path.exists(tmp):
                    try: os.remove(tmp)
                    except OSError: pass
                sys.stderr.write(f"[thumbnail] upload failed for {name!r}: {exc}\n")
                return self._json({"error": f"thumbnail write failed: {exc}"}, 500)

        ok, version = _thumbnail_status(name)
        return self._json({
            "status": "ok", "name": name,
            "has_thumbnail": ok, "thumbnail_version": version,
            "thumbnail_source": "viewer_capture", "thumbnail_base_angle": base_angle,
        })

    # ---- Export folders (backend/export_folders.py) ------------------------
    # The Export sheet's store. The document is read and written whole; each
    # item's frozen payload is a separate asset under exports/assets/, which
    # the h5ad writer later reads from disk. These routes resolve the
    # dataset through _dataset_folder_or_404 (realpath-confined, like the
    # view previews, because they create a new subdirectory) and serialise
    # writes on the dataset's own lock.
    def _export_dataset_dir(self, name: str):
        folder = _dataset_folder_or_404(name)
        if folder is None:
            self._json({"error": f"dataset {name!r} not found"}, 404)
        return folder

    def _handle_export_folders_get(self, name: str):
        from backend import export_folders as XF
        folder = self._export_dataset_dir(name)
        if folder is None:
            return None
        try:
            return self._json(XF.load(folder))
        except XF.FolderError as exc:
            return self._json({"error": str(exc)}, exc.status)

    def _handle_export_folders_save(self, name: str):
        """POST /api/datasets/<name>/exports — body: {doc, base_version?}.
        Replies {version, saved_at}; 409 when the store moved on since
        base_version (another browser saved), 400 for a malformed document."""
        from backend import export_folders as XF
        folder = self._export_dataset_dir(name)
        if folder is None:
            return None
        body = self._read_json()
        if body is None or not isinstance(body, dict):
            return self._json({"error": "malformed JSON body"}, 400)
        doc = body.get("doc")
        base = body.get("base_version")
        if base is not None and not isinstance(base, int):
            return self._json({"error": "base_version must be an integer"}, 400)
        with _dataset_lock(name):
            try:
                return self._json(XF.save(folder, doc, base))
            except XF.FolderError as exc:
                return self._json({"error": str(exc)}, exc.status)

    def _handle_export_asset_put(self, name: str, asset_id: str):
        """POST /api/datasets/<name>/exports/assets/<id> — raw body, typed by
        Content-Type (png, jpg, svg, json, bin, pdf). Replies {id, ext, bytes}."""
        from backend import export_folders as XF
        folder = self._export_dataset_dir(name)
        if folder is None:
            return None
        ctype = (self.headers.get("Content-Type", "") or "").split(";")[0].strip().lower()
        try:
            length = int(self.headers.get("Content-Length", "0") or "0")
        except ValueError:
            length = 0
        if length <= 0:
            return self._json({"error": "empty body"}, 400)
        if length > XF.MAX_ASSET_BYTES:
            return self._json({"error": "asset too large"}, 413)
        data = self.rfile.read(length)
        with _dataset_lock(name):
            try:
                return self._json(XF.put_asset(folder, asset_id, ctype, data))
            except XF.FolderError as exc:
                return self._json({"error": str(exc)}, exc.status)

    def _handle_export_asset_delete(self, name: str, asset_id: str):
        from backend import export_folders as XF
        folder = self._export_dataset_dir(name)
        if folder is None:
            return None
        with _dataset_lock(name):
            try:
                return self._json({"removed": XF.delete_asset(folder, asset_id)})
            except XF.FolderError as exc:
                return self._json({"error": str(exc)}, exc.status)

    def _handle_export_assets_gc(self, name: str):
        """POST /api/datasets/<name>/exports/gc — delete every asset no item
        refers to. Explicit, because the sheet's Undo must outlive a removal."""
        from backend import export_folders as XF
        folder = self._export_dataset_dir(name)
        if folder is None:
            return None
        # The body is empty JSON, but it has to be consumed: left in the
        # socket, it would prefix the next request on this keep-alive
        # connection ("{}GET …" → 501).
        self._read_json()
        with _dataset_lock(name):
            try:
                return self._json({"removed": XF.gc_assets(folder)})
            except XF.FolderError as exc:
                return self._json({"error": str(exc)}, exc.status)

    def _handle_export_save(self, name: str):
        """POST /api/datasets/<name>/exports/save?name=<file>.<zip|png|pdf|svg> —
        raw body: a file the page made (the CSV bundle, a figure from Design),
        saved into the dataset's exports/ folder beside the written bundles,
        never over an existing file.
        Replies {file, dir, bytes}: the name it was saved as and the folder."""
        from urllib.parse import parse_qs, urlparse
        from backend import export_folders as XF
        folder = self._export_dataset_dir(name)
        if folder is None:
            return None
        want = (parse_qs(urlparse(self.path).query).get("name") or [""])[0]
        try:
            length = int(self.headers.get("Content-Length", "0") or "0")
        except ValueError:
            length = 0
        if length <= 0 or length > XF.MAX_SAVED_BYTES or not XF.SAVED_NAME_RE.match(want):
            # The body is not read, so the connection cannot carry another request.
            self.close_connection = True
            if length <= 0:
                return self._json({"error": "empty body"}, 400)
            if length > XF.MAX_SAVED_BYTES:
                return self._json({"error": "file too large"}, 413)
            return self._json({"error": f"invalid file name {want!r}"}, 400)
        try:
            return self._json(XF.save_file(folder, want, self.rfile, length, lock=_dataset_lock(name)))
        except XF.FolderError as exc:
            self.close_connection = True
            return self._json({"error": str(exc)}, exc.status)

    # ---- Export builds (backend/export_build.py) --------------------------
    def _export_folder_from_body(self, name: str):
        """(dataset dir, folder, body) for a build or an estimate, or None
        after answering the error."""
        from backend import export_folders as XF
        folder_dir = self._export_dataset_dir(name)
        if folder_dir is None:
            return None
        body = self._read_json()
        if body is None or not isinstance(body, dict):
            self._json({"error": "malformed JSON body"}, 400)
            return None
        try:
            doc = XF.load(folder_dir)
        except XF.FolderError as exc:
            self._json({"error": str(exc)}, exc.status)
            return None
        fid = body.get("folder_id")
        fo = next((f for f in doc.get("folders", []) if f.get("id") == fid), None)
        if fo is None:
            self._json({"error": "unknown folder — save the folders first"}, 404)
            return None
        return folder_dir, fo, body

    def _handle_export_estimate(self, name: str):
        """POST /api/datasets/<name>/exports/estimate {folder_id, include_x?}
        → {bytes, source, n_cells}: a rough size before anything is written."""
        from backend import export_build as XB
        got = self._export_folder_from_body(name)
        if got is None:
            return None
        folder_dir, fo, body = got
        include_x = body.get("include_x", fo.get("include_x", True)) is not False
        try:
            return self._json(XB.estimate(folder_dir, fo, include_x=include_x))
        except Exception as exc:  # noqa: BLE001 — an estimate must never break the sheet
            return self._json({"bytes": None, "error": str(exc)})

    def _handle_export_plan(self, name: str):
        """POST /api/datasets/<name>/exports/plan {folder_id, include_x?} → the
        file as it would be written (export_build.plan): obs columns in order
        with their origin, obsm, var, uns, X, figures, problems. Writes nothing."""
        from backend import export_build as XB
        got = self._export_folder_from_body(name)
        if got is None:
            return None
        folder_dir, fo, body = got
        include_x = body.get("include_x", fo.get("include_x", True)) is not False
        try:
            return self._json(XB.plan(folder_dir, fo, include_x=include_x))
        except Exception as exc:  # noqa: BLE001 — a plan must never break the sheet
            sys.stderr.write(traceback.format_exc())
            return self._json({"error": str(exc)}, 500)

    def _handle_export_build_start(self, name: str):
        """POST /api/datasets/<name>/exports/build {folder_id, include_x?}
        → {job_id}. One build per dataset at a time (409 while one runs)."""
        from backend import export_build as XB
        got = self._export_folder_from_body(name)
        if got is None:
            return None
        folder_dir, fo, body = got
        include_x = body.get("include_x", fo.get("include_x", True)) is not False
        now = time.time()
        with _EXPORT_JOBS_LOCK:
            for jid, j in list(_EXPORT_JOBS.items()):
                if j["finished_at"] is not None and now - j["finished_at"] > _EXPORT_JOB_TTL_S:
                    _EXPORT_JOBS.pop(jid, None)
            running = next((jid for jid, j in _EXPORT_JOBS.items()
                            if j["dataset"] == name and j["status"] == "running"), None)
            if running:
                return self._json({"error": "an export of this dataset is already running", "job_id": running}, 409)
            job_id = uuid.uuid4().hex[:12]
            # The build reads and writes this dataset's folder until it ends, so
            # the folder is claimed as an attach job claims it (_claim_dataset):
            # a rename or a delete meanwhile answers 409.
            held = _claim_dataset(name, "export", "it is being exported", job_id)
            if held is not None:
                return self._json(_busy_error(held), 409)
            job = {"status": "running", "pct": 0, "msg": "starting", "dataset": name,
                   "folder": fo.get("name"), "started_at": now, "finished_at": None,
                   "error": None, "result": None, "cancel": False}
            _EXPORT_JOBS[job_id] = job

        def _release():
            _release_dataset(name, job_id)

        def _progress(pct, msg):
            with _EXPORT_JOBS_LOCK:
                j = _EXPORT_JOBS.get(job_id)
                if j is None or j["status"] != "running":
                    return
                j["pct"] = max(j["pct"], min(99, int(pct)))
                j["msg"] = str(msg)

        def _should_cancel():
            with _EXPORT_JOBS_LOCK:
                j = _EXPORT_JOBS.get(job_id)
                return bool(j and j["cancel"])

        def _run():
            try:
                res = XB.build(folder_dir, fo, include_x=include_x, progress=_progress,
                               should_cancel=_should_cancel)
                result = {"file": res["name"], "dir": os.path.realpath(os.path.dirname(res["path"])),
                          "bytes": res["bytes"], "n_cells": res["n_cells"], "source": res["source"],
                          "notes": res["notes"], "h5ad": res["h5ad_name"]}
                with _EXPORT_JOBS_LOCK:
                    j = _EXPORT_JOBS.get(job_id)
                    if j is not None:
                        j.update(status="done", pct=100, msg="done", result=result, finished_at=time.time())
            except XB.Cancelled:
                with _EXPORT_JOBS_LOCK:
                    j = _EXPORT_JOBS.get(job_id)
                    if j is not None:
                        j.update(status="cancelled", msg="cancelled", finished_at=time.time())
            except XB.BuildError as exc:
                with _EXPORT_JOBS_LOCK:
                    j = _EXPORT_JOBS.get(job_id)
                    if j is not None:
                        j.update(status="error", msg="failed", error=str(exc), finished_at=time.time())
            except Exception as exc:  # noqa: BLE001
                sys.stderr.write(traceback.format_exc())
                with _EXPORT_JOBS_LOCK:
                    j = _EXPORT_JOBS.get(job_id)
                    if j is not None:
                        j.update(status="error", msg="failed",
                                 error=f"{type(exc).__name__}: {exc}", finished_at=time.time())
            finally:
                _release()

        try:
            threading.Thread(target=_run, name=f"export-{job_id}", daemon=True).start()
        except BaseException:
            _release()                        # no build will ever release it
            raise
        return self._json({"job_id": job_id})

    def _handle_export_files(self, name: str):
        """GET /api/datasets/<name>/exports/files → {dir, files: [{h5ad, bytes,
        modified, folder_slug, zip, zip_bytes}]}: every .h5ad the Export sheet
        wrote into exports/ (`dir`, on this computer), newest first, each with
        the latest bundle of the same folder. The .h5ad is what the sheet
        browses (export_file); the zip holds it with its figures and manifest."""
        from backend import export_folders as XF
        folder = self._export_dataset_dir(name)
        if folder is None:
            return None
        d = XF.exports_dir(folder)
        if not os.path.isdir(d):
            return self._json({"dir": os.path.realpath(d), "files": []})
        zips = []
        for fn in os.listdir(d):
            if fn.endswith(".zip") and not fn.startswith("."):
                try:
                    st = os.stat(os.path.join(d, fn))
                except OSError:
                    continue
                zips.append({"name": fn, "bytes": st.st_size, "mtime": st.st_mtime})
        out = []
        ds_slug = re.sub(r"[^A-Za-z0-9]+", "_", name).strip("_").lower()
        for fn in os.listdir(d):
            if not fn.endswith(".h5ad") or fn.startswith("."):
                continue
            try:
                st = os.stat(os.path.join(d, fn))
            except OSError:
                continue
            stem = fn[:-5]
            slug = stem[len(ds_slug) + 1:] if stem.startswith(ds_slug + "_") else stem
            mine = sorted([z for z in zips if z["name"].startswith(slug + "_")], key=lambda z: z["mtime"], reverse=True)
            out.append({"h5ad": fn, "bytes": st.st_size,
                        "modified": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(st.st_mtime)),
                        "folder_slug": slug,
                        "zip": mine[0]["name"] if mine else None,
                        "zip_bytes": mine[0]["bytes"] if mine else None})
        out.sort(key=lambda f: f["modified"], reverse=True)
        return self._json({"dir": os.path.realpath(d), "files": out})

    def _handle_export_build_status(self, name: str):
        from urllib.parse import parse_qs, urlparse
        q = parse_qs(urlparse(self.path).query)
        jid = (q.get("job") or [""])[0]
        with _EXPORT_JOBS_LOCK:
            j = _EXPORT_JOBS.get(jid)
            snap = dict(j) if j and j["dataset"] == name else None
        if snap is None:
            return self._json({"error": "unknown job"}, 404)
        snap.pop("cancel", None)
        return self._json(snap)

    def _handle_export_build_cancel(self, name: str):
        body = self._read_json() or {}
        jid = str(body.get("job_id") or "")
        with _EXPORT_JOBS_LOCK:
            j = _EXPORT_JOBS.get(jid)
            if j is None or j["dataset"] != name:
                return self._json({"error": "unknown job"}, 404)
            j["cancel"] = True
        return self._json({"ok": True})

    def _handle_view_preview_status(self, name: str):
        """GET /api/datasets/<name>/view-previews — availability/cache info
        for all four Choose-a-View chooser preview variants (Spatial/QC x
        dark/light), plus the CURRENT fingerprint of each underlying view so
        the client can decide staleness without re-deriving that logic."""
        if not _is_safe_dataset_name(name):
            return self._json({"error": f"unsafe dataset name {name!r}"}, 400)
        if _dataset_folder_or_404(name) is None:
            return self._json({"error": f"dataset {name!r} not found"}, 404)
        return self._json({
            "schema_version": VIEW_PREVIEW_SCHEMA_VERSION,
            "variants": _view_preview_status_all(name),
            "fingerprint": {
                "spatial": _dataset_spatial_fingerprint(name),
                "qc": _dataset_qc_fingerprint(name),
            },
        })

    def _handle_plinth(self, name: str):
        """GET /api/datasets/<name>/plinth
              → 200 {status:"ready", version, base, asset}   assets on disk
              → 202 {status:"building", pct, msg}            queued or building
              → 200 {status:"error" | "unavailable", error}  show the thumbnail

        Asking IS the request to build: the assets are a cache of the
        converted dataset, like its thumbnail, and the page has nothing better
        to show until they exist. The dataset folder is the same one
        thumbnail.png and meta_patch write into, so an admin-placed symlinked
        dataset (shared converted store) gets its assets beside its data."""
        if not _is_safe_dataset_name(name):
            return self._json({"error": f"unsafe dataset name {name!r}"}, 400)
        folder = os.path.join(DATASETS_DIR, name)
        if not os.path.isfile(os.path.join(folder, "meta.json")):
            return self._json({"error": f"dataset {name!r} not found"}, 404)
        # numpy is optional for serving (see serve.sh); without it the page
        # keeps the dataset's thumbnail, which is a state, not a failure.
        try:
            from backend import plinth
        except ImportError as exc:
            return self._json({"status": "unavailable",
                               "error": f"the Showcase needs numpy ({exc})"})
        payload, status = _plinth_request(name, plinth)
        return self._json(payload, status)

    def _handle_view_preview_upload(self, name: str, view: str, theme: str):
        """POST /api/datasets/<name>/view-previews/<view>/<theme> — store one
        Choose-a-View full-screen capture. Body is the raw PNG bytes.

        Mirrors _handle_thumbnail_upload's exact validation/atomic-write
        recipe (name + path containment, PNG-only, size ceiling, exact-
        dimension check, temp file inside the target dir + os.replace,
        re-validated from disk before commit), parametrized for this
        feature's own directory, dimensions and sidecar — it can never be
        confused with, or overwrite, thumbnail.png / thumbnail.json, and a
        write failure here leaves any previously-stored valid capture
        untouched (the temp file is discarded, os.replace never runs)."""
        if not _is_safe_dataset_name(name):
            return self._json({"error": f"unsafe dataset name {name!r}"}, 400)
        if view not in VIEW_PREVIEW_VIEWS or theme not in VIEW_PREVIEW_THEMES:
            return self._json({"error": "unknown view or theme"}, 400)
        folder = _dataset_folder_or_404(name)
        if folder is None:
            return self._json({"error": f"dataset {name!r} not found"}, 404)

        ctype = (self.headers.get("Content-Type", "") or "").split(";")[0].strip().lower()
        if ctype != "image/png":
            return self._json({"error": "expected Content-Type image/png"}, 415)
        try:
            length = int(self.headers.get("Content-Length", "0") or "0")
        except ValueError:
            length = 0
        if length <= 0:
            return self._json({"error": "empty body"}, 400)
        if length > VIEW_PREVIEW_MAX_BYTES:
            return self._json({"error": "payload too large"}, 413)
        # ?composition=<tag>: recorded in the sidecar as sent (a short safe token), never interpreted here
        from urllib.parse import urlparse, parse_qs
        composition = (parse_qs(urlparse(self.path).query).get("composition") or [None])[0]
        if composition is not None and not re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", composition):
            composition = None

        data = self.rfile.read(length)
        if not data or len(data) < 24:
            return self._json({"error": "empty or truncated PNG"}, 400)
        dims = _png_dimensions(data)
        if dims is None:
            return self._json({"error": "not a valid PNG"}, 400)
        if dims != (VIEW_PREVIEW_W, VIEW_PREVIEW_H):
            return self._json(
                {"error": f"expected {VIEW_PREVIEW_W}x{VIEW_PREVIEW_H}, got {dims[0]}x{dims[1]}"}, 400)

        preview_dir = _view_preview_dir(name)
        img_path = _view_preview_path(name, view, theme)
        status_path = _view_preview_status_path(name)
        # A distinct lock key from the bare dataset name: this must never
        # serialize against unrelated writes (thumbnail upload, meta_patch)
        # on the same dataset, only against another view-preview write.
        lock = _dataset_lock(f"{name}\0view-preview")
        with lock:
            os.makedirs(preview_dir, exist_ok=True)
            tmp = None
            try:
                fd, tmp = tempfile.mkstemp(prefix=f".{view}-{theme}_", suffix=".png", dir=preview_dir)
                with os.fdopen(fd, "wb") as f:
                    f.write(data)
                    f.flush()
                    os.fsync(f.fileno())
                with open(tmp, "rb") as f:
                    head = f.read(24)
                if _png_dimensions(head) != (VIEW_PREVIEW_W, VIEW_PREVIEW_H):
                    raise ValueError("temp PNG failed re-validation")
                os.replace(tmp, img_path)      # atomic — a prior valid capture survives any failure above this line
                tmp = None

                fingerprint = (_dataset_spatial_fingerprint(name) if view == "spatial"
                               else _dataset_qc_fingerprint(name))
                try:
                    with open(status_path) as f:
                        stored = json.load(f)
                    if not isinstance(stored, dict):
                        stored = {}
                except (OSError, ValueError):
                    stored = {}
                stored[f"{view}-{theme}"] = {
                    "schema_version": VIEW_PREVIEW_SCHEMA_VERSION,
                    "width": VIEW_PREVIEW_W, "height": VIEW_PREVIEW_H,
                    "created_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                    "fingerprint": fingerprint,
                    "composition": composition,
                }
                _atomic_write_json(status_path, stored)
            except Exception as exc:
                if tmp and os.path.exists(tmp):
                    try: os.remove(tmp)
                    except OSError: pass
                sys.stderr.write(f"[view-preview] upload failed for {name!r} {view}/{theme}: {exc}\n")
                return self._json({"error": f"view-preview write failed: {exc}"}, 500)

        return self._json({
            "status": "ok", "name": name, "view": view, "theme": theme,
            "cache_version": int(os.path.getmtime(img_path)),
            "schema_version": VIEW_PREVIEW_SCHEMA_VERSION,
        })

    @staticmethod
    def _find_cell_type_cat(meta: dict) -> dict | None:
        """Locate the extra_categorical entry that corresponds to the cell-type
        column (the one with name == 'cell_type_idx' AND source_obs matches
        meta.celltype_obs)."""
        celltype_obs = meta.get("celltype_obs")
        for e in meta.get("extra_categorical") or []:
            if e.get("name") == "cell_type_idx" and \
                    (celltype_obs is None or e.get("source_obs") == celltype_obs):
                return e
        return None

    # ---- helpers -----------------------------------------------------------

    def _resolve_h5ad_path(self, body: dict, *, preview=False) -> str:
        if "h5ad_path" in body and body["h5ad_path"]:
            check = self.server.preview_tables.check if preview else fileroot.check
            p = check(os.path.abspath(body["h5ad_path"]))
            if not os.path.isfile(p):
                raise FileNotFoundError(p)
            return p
        raise ValueError("Provide 'h5ad_path'")

    def _list_datasets(self) -> dict:
        manifest_path = os.path.join(DATASETS_DIR, "manifest.json")
        data = json.load(open(manifest_path)) if os.path.exists(manifest_path) else {"datasets": []}
        _adopt_unlisted(data)
        # Authoritative has_thumbnail: trust the file on disk, not stale manifest
        # state. A thumbnail counts only when it resolves inside DATASETS_DIR, is
        # a non-empty regular file, and starts with the PNG signature (cheap —
        # no full decode). Expose a stable thumbnail_version (mtime) so the
        # frontend can cache-bust after an explicit regeneration.
        for entry in data.get("datasets", []):
            nm = entry.get("name", "")
            ok, version = _thumbnail_status(nm)
            entry["has_thumbnail"] = ok
            if ok:
                entry["thumbnail_version"] = version
                # Preview-status (generated fallback vs real Viewer capture) and
                # the angle the base image was captured at — drives one-time
                # auto-capture eligibility and 2D display rotation on the client.
                meta = _thumbnail_meta(nm)
                entry["thumbnail_source"] = meta["source"]
                entry["thumbnail_base_angle"] = meta["base_angle"]
            else:
                entry.pop("thumbnail_version", None)
                entry.pop("thumbnail_source", None)
                entry.pop("thumbnail_base_angle", None)
        return data

    # ---- Assistant (Claude Code in the browser) ----------------------------
    # Six routes, all thin: every one of them is a lookup or a hand-off to
    # backend/agent.py, which owns the session table and the event loop the
    # CLI subprocesses live on. Nothing here blocks for longer than a session
    # lookup except `send`, and that returns as soon as the turn is QUEUED —
    # the answer arrives through /api/agent/events like everything else.

    def _agent(self):
        """The agent module, imported lazily.

        Lazily because `backend.agent` imports the Claude Agent SDK, which is
        an optional dependency: importing it at module scope would make a
        viewer-only install fail to start rather than fail to show one panel.
        """
        from backend import agent
        return agent

    def _handle_agent_status(self):
        """GET /api/agent/status — is the Assistant usable, and is anyone logged in?

        Always 200, never an error: runtime missing, not signed in and probe
        failed are states the panel renders differently, and turning them
        into HTTP failures would make the frontend guess which one it hit.

        `?force=1` bypasses the probe cache — the gate's Retry uses it, so
        "sign in, then press Retry" answers on the first press instead of
        repeating a ten-second-old answer.
        """
        from urllib.parse import parse_qs, urlparse
        force = parse_qs(urlparse(self.path).query).get("force", ["0"])[0] == "1"
        try:
            return self._json(self._agent().status(force=force))
        except Exception as exc:                                # noqa: BLE001
            return self._json({"enabled": False, "active": None, "providers": [],
                               "sdk": False, "sdk_reason": str(exc),
                               "auth": {"available": False, "logged_in": False,
                                        "reason": str(exc)}})

    def _handle_agent_login(self, action, body):
        """POST /api/agent/login, /api/agent/login/cancel {provider}: the sign-in
        card's button. Starts or stops the runtime's OWN sign-in command; no
        credential comes through here. See backend/agent_login.py."""
        from backend import agent_login
        provider = str(body.get("provider") or "")
        if not provider:
            return self._json({"error": "Which runtime?"}, status=400)
        act = agent_login.start if action == "login" else agent_login.cancel
        try:
            return self._json(act(provider))
        except KeyError as exc:
            return self._json({"error": str(exc.args[0])}, status=400)

    def _handle_agent_login_state(self):
        """GET /api/agent/login?provider=…: where that sign-in stands."""
        from urllib.parse import parse_qs, urlparse
        from backend import agent_login
        provider = parse_qs(urlparse(self.path).query).get("provider", [""])[0]
        if not provider:
            return self._json({"error": "Which runtime?"}, status=400)
        try:
            return self._json(agent_login.state(provider))
        except KeyError as exc:
            return self._json({"error": str(exc.args[0])}, status=400)

    def _handle_agent_models(self):
        """GET model capabilities from the selected user's installed runtime."""
        from urllib.parse import parse_qs, urlparse
        from backend import agent_providers
        query = parse_qs(urlparse(self.path).query)
        try:
            return self._json(agent_providers.model_catalog(
                query.get("provider", [None])[0], force=query.get("force", ["0"])[0] == "1"))
        except KeyError as exc:
            return self._json({"error": str(exc.args[0])}, status=400)

    def _handle_agent_events(self):
        """GET /api/agent/events?session=…&cursor=N — everything after N."""
        from urllib.parse import parse_qs, urlparse
        q = parse_qs(urlparse(self.path).query)
        sid = (q.get("session") or [""])[0]
        try:
            cursor = int((q.get("cursor") or ["0"])[0])
        except ValueError:
            cursor = 0
        try:
            return self._json(self._agent().poll(sid, cursor))
        except KeyError as exc:
            # 410, not 404: the session is GONE (swept, or the server
            # restarted), and the frontend's remedy is to start a new one
            # rather than to retry this request.
            return self._json({"error": str(exc)}, status=410)

    def _handle_agent_artifact(self, path):
        """GET /api/agent/artifact/<session>/<file> — one published figure.

        The containment check lives in `agent.artifact_path`, which resolves
        against that session's run directory and refuses anything outside it.

        These bytes are written by a language model into a directory it may
        write to without being asked, and the panel's figure button opens this
        URL as a TOP-LEVEL DOCUMENT on the viewer's own origin — the origin
        `_guard_agent_route` exists to trust. `agent_tools._normalise` refuses
        to publish anything that is not a raster image, so this should never be
        markup; the headers below are the second, independent gate, and they
        are the same pair `_handle_plugin_preview` uses for the same reason.
        `nosniff` also stops a PNG whose extension lies from being re-typed by
        the browser into something executable.

        ValueError and OSError are caught alongside KeyError because a NUL or
        an over-long component reaches `os.path.realpath` inside
        `artifact_path` and raises out of it; unhandled, that escapes `do_GET`
        (which has no wrapper) and tears down the keep-alive socket with a
        stderr traceback rather than answering 404.
        """
        from urllib.parse import unquote
        rest = path[len("/api/agent/artifact/"):]
        sid, _, filename = rest.partition("/")
        if not sid or not filename:
            return self.send_error(404)
        try:
            full = self._agent().artifact_path(sid, unquote(filename))
        except (KeyError, ValueError, OSError):
            return self.send_error(404)
        return self._serve_file(full, no_store=True, extra_headers=(
            ("Content-Security-Policy", "default-src 'none'"),
            ("X-Content-Type-Options", "nosniff"),
        ))

    #: A published panel is a result summary, not a data export: the table is
    #: already capped at 200 rows upstream. One megabyte is far above anything
    #: legitimate and far below anything that could be used to exhaust memory.
    INTERNAL_MAX_BODY = 1024 * 1024

    def _handle_internal_publish(self):
        """POST /api/agent/internal/publish — a tool server, publishing.

        Reached only by a PointillViz MCP server running as a child process,
        which cannot use the same-origin guard: it is not a browser and sends
        neither `Origin` nor `Sec-Fetch-Site`. So this route authenticates
        instead, with a per-session bearer the child was given in its
        environment, and refuses everything else:

          * the peer must be loopback — checked on the socket, not on a header
          * POST only, `application/json` only, and a bounded body
          * `Authorization: Bearer <token>`, compared in constant time and
            bound to exactly one session
          * the panel is validated AGAIN here, because what a child sends is
            not what a tool produced until this server has checked it

        The token never appears in a response, an event, the record or a log
        line, and neither does this URL.
        """
        peer = (self.client_address or ("",))[0]
        if peer not in ("127.0.0.1", "::1"):
            return self._json({"error": "Not available."}, status=404)
        if (self.headers.get("Content-Type") or "").split(";")[0].strip() \
                != "application/json":
            return self._json({"error": "Content-Type must be application/json."},
                              status=415)
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = -1
        if length <= 0 or length > self.INTERNAL_MAX_BODY:
            return self._json({"error": "Body missing or too large."}, status=413)
        auth = self.headers.get("Authorization") or ""
        token = auth[7:] if auth[:7].lower() == "bearer " else ""
        try:
            body = json.loads(self.rfile.read(length) or b"{}")
        except ValueError:
            return self._json({"error": "The body must be JSON."}, status=400)
        if not isinstance(body, dict):
            return self._json({"error": "The body must be a JSON object."}, status=400)
        try:
            out = self._agent().publish_from_tool(
                str(body.get("session_id") or ""), token, body.get("panel"),
                str(body.get("request_id") or ""))
        except KeyError:
            # Unknown session, closed session and wrong token are one answer on
            # purpose: the difference would let a caller enumerate sessions.
            return self._json({"error": "Not authorised for this session."},
                              status=403)
        except ValueError as exc:
            return self._json({"error": str(exc)}, status=400)
        except Exception as exc:                                # noqa: BLE001
            return self._json({"error": f"Could not publish: {exc}"}, status=500)
        return self._json(out)

    def _handle_internal_run_plugin(self):
        """POST /api/agent/internal/run_plugin — a tool server, running a tool.

        The same shape as `_handle_internal_publish`, and reached the same way:
        only from a PointillViz MCP server running as a child process, only
        over loopback, only with the per-session bearer it was handed in its
        environment. See that method for why the route authenticates instead
        of using the same-origin guard.

        WHY IT EXISTS AT ALL. `pointillviz_tool.launch` starts the tool in a
        process group of its own and reaps it, or kills that group on a cancel,
        in whichever process started it. Started from the MCP child — which the
        vendor's app-server owns and destroys at session teardown — a plugin
        outlives its reaper and runs on, detached, until it ends by itself.
        Started HERE, the reaper is this server, which outlives every
        session-level teardown, exactly as it does for Claude. The run is on
        the CPU, as `run_plugin` defaults.

        This request holds one `ThreadingMixIn` thread for the length of the
        run and blocks nothing else — in particular not the agent loop, where
        every session's pump, approval and interrupt live.
        """
        peer = (self.client_address or ("",))[0]
        if peer not in ("127.0.0.1", "::1"):
            return self._json({"error": "Not available."}, status=404)
        if (self.headers.get("Content-Type") or "").split(";")[0].strip() \
                != "application/json":
            return self._json({"error": "Content-Type must be application/json."},
                              status=415)
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = -1
        if length <= 0 or length > self.INTERNAL_MAX_BODY:
            return self._json({"error": "Body missing or too large."}, status=413)
        auth = self.headers.get("Authorization") or ""
        token = auth[7:] if auth[:7].lower() == "bearer " else ""
        try:
            body = json.loads(self.rfile.read(length) or b"{}")
        except ValueError:
            return self._json({"error": "The body must be JSON."}, status=400)
        if not isinstance(body, dict):
            return self._json({"error": "The body must be a JSON object."}, status=400)
        payload = body.get("payload")
        if isinstance(payload, dict) and isinstance(payload.get("dataset_dir"), str):
            # A tool run reads the dataset and writes its plugin_cache into it
            # for as long as it runs: a use of it (_enter_dataset_use), under the
            # name the dataset has now.
            given = os.path.normpath(payload["dataset_dir"])
            real = self._use_dataset(os.path.basename(given))
            if real != os.path.basename(given):
                payload["dataset_dir"] = os.path.join(os.path.dirname(given), real)
        try:
            out = self._agent().run_plugin_from_tool(
                str(body.get("session_id") or ""), token, body.get("payload"),
                str(body.get("request_id") or ""))
        except KeyError:
            # One answer for unknown session, closed session and wrong token,
            # for the reason given on the publish route.
            return self._json({"error": "Not authorised for this session."},
                              status=403)
        except ValueError as exc:
            return self._json({"error": str(exc)}, status=400)
        except Exception as exc:                                # noqa: BLE001
            return self._json({"error": f"Could not run the tool: {exc}"},
                              status=500)
        return self._json(out)

    def _handle_internal_viewer_action(self):
        """POST /api/agent/internal/viewer_action — a tool server, asking the
        live browser tab to change what the viewer shows.

        The same shape as `_handle_internal_publish`, reached the same way —
        only from Codex's `LoopbackPort`, running as a child process, only
        over loopback, only with the per-session bearer it was handed in its
        environment (Antigravity's `UdsLoopbackPort` reaches the equivalent
        server-side logic over its own UDS socket instead, never over HTTP —
        see `antigravity_cli._UdsLoopbackServer`).

        This request can legitimately BLOCK for a while: `apply_viewer_action`
        may suspend for a live person to click Allow/Deny (up to
        `PERMISSION_TIMEOUT_S`) before it ever asks the browser to apply
        anything (up to `Session.VIEWER_ACTION_TIMEOUT_S` more) — this thread
        holds nothing else while it waits, exactly like
        `_handle_internal_run_plugin`.
        """
        peer = (self.client_address or ("",))[0]
        if peer not in ("127.0.0.1", "::1"):
            return self._json({"error": "Not available."}, status=404)
        if (self.headers.get("Content-Type") or "").split(";")[0].strip() \
                != "application/json":
            return self._json({"error": "Content-Type must be application/json."},
                              status=415)
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = -1
        if length <= 0 or length > self.INTERNAL_MAX_BODY:
            return self._json({"error": "Body missing or too large."}, status=413)
        auth = self.headers.get("Authorization") or ""
        token = auth[7:] if auth[:7].lower() == "bearer " else ""
        try:
            body = json.loads(self.rfile.read(length) or b"{}")
        except ValueError:
            return self._json({"error": "The body must be JSON."}, status=400)
        if not isinstance(body, dict):
            return self._json({"error": "The body must be a JSON object."}, status=400)
        try:
            out = self._agent().apply_viewer_action_from_tool(
                str(body.get("session_id") or ""), token,
                str(body.get("tool") or ""), body.get("args"),
                str(body.get("request_id") or ""),
                can_ask=bool(body.get("can_ask", True)))
        except KeyError:
            return self._json({"error": "Not authorised for this session."},
                              status=403)
        except ValueError as exc:
            return self._json({"error": str(exc)}, status=400)
        except Exception as exc:                                # noqa: BLE001
            return self._json({"error": f"Could not apply the viewer action: {exc}"},
                              status=500)
        return self._json(out)

    #: A 640x400 canvas capture, PNG, compresses to a few hundred KB at most,
    #: and the assistant's 1280x800 one to a few MB at worst (4.1 MB raw
    #: RGBA); the ceiling only guards a pathological payload, the same role
    #: `_THUMBNAIL_MAX_BYTES` plays for the dataset-thumbnail upload.
    SCREENSHOT_MAX_BYTES = 8 * 1024 * 1024

    def _handle_agent_screenshot_upload(self, session_id: str):
        """POST /api/agent/sessions/<id>/screenshot — one explicit "attach
        current view" capture. Same-origin only (`_guard_agent_route`, called
        by `do_POST` before this method, refuses anything else for every
        `/api/agent/*` path).

        Body is the raw PNG bytes `SCREENSHOT._captureThumbnail640x400()`
        produced. Content-type + size guards run BEFORE reading the body, the
        same order `_handle_thumbnail_upload` uses; the bytes are then
        validated by `backend.screenshot_validate.validate` — PNG magic,
        EXACT 640x400 dimensions, and a real pixel decode's blank/black
        rejection, not merely a re-check of the browser's own gate — before
        anything is written. `Session.save_screenshot` places the file under
        this session's own run directory; the reference it returns is a
        relative path, never bytes, never a data: URL.
        """
        ctype = (self.headers.get("Content-Type", "") or "").split(";")[0].strip().lower()
        if ctype != "image/png":
            return self._json({"error": "expected Content-Type image/png"}, status=415)
        try:
            length = int(self.headers.get("Content-Length", "0") or "0")
        except ValueError:
            length = 0
        if length <= 0:
            return self._json({"error": "empty body"}, status=400)
        if length > self.SCREENSHOT_MAX_BYTES:
            return self._json({"error": "payload too large"}, status=413)
        data = self.rfile.read(length)
        from backend import screenshot_validate
        ok, reason = screenshot_validate.validate(data)
        if not ok:
            return self._json({"error": reason}, status=400)
        try:
            out = self._agent().save_screenshot(session_id, data)
        except KeyError as exc:
            return self._json({"error": str(exc)}, status=410)
        except OSError as exc:
            return self._json({"error": f"could not save screenshot: {exc}"},
                              status=500)
        return self._json(out)

    def _handle_agent_post(self, action):
        """POST /api/agent/<action> — session, send, interrupt, close, permission, policy."""
        agent = self._agent()
        body = self._read_json()
        if body is None:
            return self._json({"error": "Malformed JSON body."}, status=400)
        # `_read_json` returns None only for MALFORMED JSON. `[1,2]` and `5` are
        # perfectly good JSON, and would reach `body.get(...)` as an
        # AttributeError — which is neither KeyError nor RuntimeError, so it
        # would fall through to `do_POST`'s catch-all and answer 500 with a full
        # Python traceback in the response body.
        if not isinstance(body, dict):
            return self._json({"error": "The body must be a JSON object."}, status=400)
        sid = str(body.get("session_id") or "")
        if action in ("login", "login/cancel"):
            return self._handle_agent_login(action, body)
        try:
            if action == "session":
                # `notebook`: continue that notebook (its live session, or a
                # new one on its record and its own runtime) — see
                # agent.reopen_session. A RuntimeError (its runtime is not
                # available) is answered 409 below, like any other.
                notebook = body.get("notebook")
                if notebook:
                    try:
                        return self._json(agent.reopen_session(str(notebook)))
                    except KeyError as exc:
                        return self._json({"error": str(exc.args[0])}, status=404)
                # An explicit provider id, or none for the registry's default.
                # An unknown one is the caller's mistake, not a server error.
                try:
                    return self._json(agent.create_session(
                        str(body.get("provider") or "") or None,
                        model=body.get("model"), effort=body.get("effort")))
                except KeyError as exc:
                    return self._json({"error": str(exc.args[0])}, status=400)
            if action == "send":
                text = str(body.get("text") or "").strip()
                if not text:
                    return self._json({"error": "Nothing to send."}, status=400)
                # `context` gets the same treatment for the same reason, and
                # it is worse there: a string passes `or {}` unchanged and
                # blows up on `.get("dataset")` inside `Session.send` — AFTER
                # the `user` event has been emitted, so the notebook is left
                # holding a numbered entry for a message that was never sent.
                context = body.get("context")
                if not isinstance(context, dict):
                    context = {}
                # A page opened before a rename (one the rename's broadcast did
                # not reach) still names the old dataset: the Assistant is told
                # the name its tools can open.
                ds = context.get("dataset")
                if isinstance(ds, str) and _alias(ds) != ds:
                    context["dataset"] = _alias(ds)
                    vc = context.get("view_context")
                    if isinstance(vc, dict) and vc.get("dataset") == ds:
                        vc["dataset"] = context["dataset"]
                return self._json(agent.send(sid, text, context))
            if action == "interrupt":
                return self._json(agent.interrupt(sid))
            if action == "close":
                # Deliberately NOT raising KeyError for an unknown id: the
                # caller is a browser giving up a session it has already
                # stopped rendering, and a 410 it would only discard is
                # noise. See agent.close_session.
                return self._json(agent.close_session(sid))
            if action == "permission":
                return self._json(agent.answer_permission(
                    sid, str(body.get("request_id") or ""),
                    bool(body.get("allow"))))
            if action == "viewer_action_result":
                # The browser's answer to one `viewer_action` event — see
                # Session.apply_viewer_action. Same-origin only, like every
                # other /api/agent/ route (`_guard_agent_route`, in do_POST);
                # scoped to `sid`'s OWN pending actions by construction, since
                # `resolve_viewer_action` only ever looks an id up in that
                # one session's `_viewer_actions` dict — another session's
                # request id, even if guessed, resolves nothing there.
                #
                # `detail` is optional, browser-reported structured facts
                # about what actually happened (set_viewer_selection's
                # before/after counts, e.g.) — bounded here the same way
                # every other browser-supplied JSON blob in this app is
                # (view_context.py's own MAX_STR/MAX_PANELS caps are the same
                # idea): a dict, a handful of keys, a few hundred bytes.
                # Anything else is dropped, never trusted or echoed back
                # unbounded — this is a courtesy report, not a place for the
                # browser to smuggle an arbitrary payload through to the
                # model via a channel with no size cap.
                raw_detail = body.get("detail")
                detail = None
                if isinstance(raw_detail, dict) and len(raw_detail) <= 20:
                    try:
                        if len(json.dumps(raw_detail)) <= 4096:
                            detail = raw_detail
                    except (TypeError, ValueError):
                        detail = None
                # `view_context`: the view as it stands after the action,
                # validated by the same `view_context.validate` a message's
                # own goes through (Session.refresh_view_context).
                return self._json(agent.answer_viewer_action(
                    sid, str(body.get("request_id") or ""),
                    bool(body.get("ok")), str(body.get("error") or ""), detail,
                    body.get("view_context")))
            if action == "policy":
                out = {}
                if "allow_commands" in body:
                    out.update(agent.set_allow_commands(
                        sid, bool(body.get("allow_commands"))))
                if "viewer_control" in body:
                    out.update(agent.set_viewer_control(
                        sid, str(body.get("viewer_control") or "")))
                return self._json(out)
        except KeyError as exc:
            return self._json({"error": str(exc)}, status=410)
        except ValueError as exc:
            return self._json({"error": str(exc)}, status=400)
        except RuntimeError as exc:
            # The refusals a user can act on: the SDK is missing, a turn is
            # already running. 409 so the panel can show the message rather than
            # a generic failure.
            return self._json({"error": str(exc)}, status=409)
        return self.send_error(404)

    def _read_json(self):
        """Parsed JSON body, or None if the body is not valid JSON.

        Returning None rather than raising: a malformed body is a client error,
        and letting JSONDecodeError escape would turn it into a 500 with a full
        Python traceback in the response. Every caller treats None as 400. A
        body that is absent entirely is still {} , which is what the handlers
        with all-optional fields expect.

        A top-level "dataset" is a dataset name in every body that has one (the
        analysis routes, QC, the AnnData panel, plugins/run), so this is where a
        request starts counting as a use of its dataset (_use_dataset), and
        where a renamed dataset's old name becomes its current one. Only that:
        a name that is no alias leaves the body as it came."""
        n = int(self.headers.get("Content-Length", "0") or "0")
        raw = self.rfile.read(n) if n else b""
        try:
            body = json.loads(raw or b"{}")
        except (json.JSONDecodeError, UnicodeDecodeError):
            return None
        if isinstance(body, dict) and isinstance(body.get("dataset"), str):
            real = self._use_dataset(body["dataset"])
            if real != body["dataset"]:
                body["dataset"] = real
        return body

    def _use_dataset(self, name):
        """Count this request as working on `name` until do_POST ends it (see
        _enter_dataset_use), and return the name to work on: the current one
        when `name` is a renamed dataset's old name."""
        real = _enter_dataset_use(name)
        self._dataset_uses.append(real)
        return real

    def _claim_import(self, name):
        """convert()'s on_name: the folder an import is about to write is
        claimed until do_POST ends. Its meta.json is written at convert's step
        10 and its manifest entry at step 11, with the QC pass between (seconds
        to a minute); a rename or a delete in that window would move or remove
        the folder under it, and _adopt_unlisted would list it half-written. A
        name another change holds stops the import, before it writes, with 409."""
        held = _claim_dataset(name, "convert", "it is being imported")
        if held is not None:
            raise _DatasetBusy(held)
        self._import_claims.append(name)

    def _end_dataset_uses(self) -> None:
        uses, self._dataset_uses = getattr(self, "_dataset_uses", []), []
        for name in uses:
            _leave_dataset_use(name)
        claims, self._import_claims = getattr(self, "_import_claims", []), []
        for name in claims:
            _release_dataset(name)

    def _json(self, obj, status: int = 200):
        # Recursively swap NaN / ±Inf for None so the browser's
        # Response.json() always succeeds (NaN is invalid JSON). Then
        # allow_nan=False acts as a backstop assertion.
        body = json.dumps(_strip_nonfinite(obj), allow_nan=False,
                          default=_json_default).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        if status >= 400:
            # Several POST handlers reject a request BEFORE reading its body
            # (wrong Content-Type, oversized payload, unknown dataset). Under
            # keep-alive those unread bytes would be parsed as the next request
            # line on this socket. Closing is the one fix that covers every such
            # path without having to find them all, and errors are rare enough
            # that losing the connection costs nothing.
            self.send_header("Connection", "close")
            self.close_connection = True
        self.end_headers()
        if not self._head_only:
            self.wfile.write(body)
        # Truthy on purpose: _dataset_dir_or_error's error branches are
        # `return None, self._json(...)`, and every caller checks
        # `if err: return err`. A falsy return (None) would let the caller
        # carry on with `dataset_dir=None` after the response was already
        # sent, and crash a moment later with a spurious traceback. Nothing
        # else in this file uses _json's return value.
        return True

    def _serve_dataset_file(self, path=None):
        # /datasets/<name>/<file>
        rel = (path or self.path)[len("/datasets/"):].split("?", 1)[0]
        # A file of a dataset renamed during this run, asked for by its old name
        # (a page opened before the rename), comes from the renamed folder.
        head, sep, rest = rel.partition("/")
        if sep and head:
            real = _alias(head)
            if real != head:
                rel = f"{real}/{rest}"
        # Disallow path traversal
        if ".." in rel.split("/"):
            return self.send_error(403)
        path = os.path.normpath(os.path.join(DATASETS_DIR, rel))
        if not path.startswith(os.path.abspath(DATASETS_DIR)):
            return self.send_error(403)
        if rel == "manifest.json":
            return self._serve_file(path, no_store=True)
        # Pyramid + polygon tiles. Decide by PATH PREFIX, not by extension: a
        # .jpg thumbnail elsewhere under datasets/ is not a tile and must keep
        # the ordinary one-day cache.
        seg = rel.split("/")
        # Plinth assets are fetched with ?v=<fingerprint>, which changes with
        # every rebuild, so the bytes behind one URL never change. The sidecar
        # stays revalidated (json is always no-store below).
        if len(seg) == 3 and seg[1] == "plinth" and not rel.endswith(".json"):
            return self._serve_file(path, immutable=True)
        # transcripts/** (genes.bin + tiles/L*/..bin) is raw, never gzipped,
        # so it takes the immutable branch below WITH Range: a selected gene
        # is one Range prefix of genes.bin.
        is_tile = len(seg) > 2 and seg[1] in ("images", "polygons", "transcripts")
        if is_tile and rel.endswith(".pgb.gz"):
            # Stored gzipped and served as-is; the browser inflates it. Doing it
            # this way is what keeps decode off the main thread.
            return self._serve_file(path, ctype="application/octet-stream",
                                    immutable=True, content_encoding="gzip")
        if is_tile:
            return self._serve_file(path, immutable=True)
        return self._serve_file(path)

    def _serve_file(self, path: str, ctype: str = None, no_store: bool = False,
                    immutable: bool = False, content_encoding: str = None,
                    extra_headers: tuple = ()):
        # One stat, not isfile() + getsize(): two syscalls per tile is real work
        # when a zoom step asks for a hundred of them.
        try:
            st = os.stat(path)
        except OSError:
            return self.send_error(404)
        if not stat_module.S_ISREG(st.st_mode):
            return self.send_error(404)
        size = st.st_size
        if ctype is None:
            ctype = self.guess_type(path)
        rng = self.headers.get("Range")
        ext = path.rsplit(".", 1)[-1].lower()
        if no_store or ext in ("html", "js", "css", "json"):
            cache_header = ("Cache-Control", "no-store, must-revalidate")
        elif immutable:
            # Pyramid tiles and polygon tiles are content-addressed by their
            # (level, x, y) path and are rewritten only by a re-ingest, which
            # also rewrites meta.json. `immutable` is not about bytes, it is
            # about the revalidation round trip: an all-304 revalidation of a
            # warm tile cache can be SLOWER than re-downloading every tile.
            cache_header = ("Cache-Control", "public, max-age=31536000, immutable")
        else:
            cache_header = ("Cache-Control", "public, max-age=86400")

        f = open(path, "rb")
        if not rng:
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(size))
            if content_encoding:
                # The file on disk is ALREADY in this encoding, so Content-Length
                # is the compressed length and the browser inflates natively.
                # Deliberately no Accept-Ranges here: Range plus a stored
                # Content-Encoding is ambiguous about which byte space the range
                # refers to, and these files are always fetched whole.
                self.send_header("Content-Encoding", content_encoding)
            else:
                self.send_header("Accept-Ranges", "bytes")
            self.send_header(*cache_header)
            # Sent on BOTH the 200 and the 206 below: a caller that asks for a
            # security header must not lose it because the client happened to
            # send a Range. See _handle_agent_artifact.
            for name, value in extra_headers:
                self.send_header(name, value)
            self.end_headers()
            if not self._head_only:
                self._copy(f, self.wfile)
            f.close()
            return

        m = re.match(r"bytes=(\d*)-(\d*)$", rng.strip())
        if not m:
            f.close()
            return self.send_error(416, "Bad Range")
        s, e = m.group(1), m.group(2)
        if s == "" and e == "":
            f.close()
            return self.send_error(416)
        if s == "":
            length = int(e)
            start, end = max(0, size - length), size - 1
        else:
            start = int(s)
            end = int(e) if e else size - 1
        if start >= size or end >= size or start > end:
            self.send_response(416)
            self.send_header("Content-Range", f"bytes */{size}")
            # Without this the client cannot know the 416 has no body and reads
            # the NEXT response on the socket as this one's payload.
            self.send_header("Content-Length", "0")
            self.end_headers()
            f.close()
            return
        length = end - start + 1
        self.send_response(206)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.send_header("Content-Length", str(length))
        self.send_header("Accept-Ranges", "bytes")
        self.send_header(*cache_header)
        for name, value in extra_headers:
            self.send_header(name, value)
        self.end_headers()
        if self._head_only:
            f.close()
            return
        f.seek(start)
        remaining = length
        while remaining > 0:
            chunk = f.read(min(1 << 16, remaining))
            if not chunk:
                break
            self.wfile.write(chunk)
            remaining -= len(chunk)
        f.close()

    def _copy(self, src, dst, bufsize: int = 1 << 16):
        while True:
            buf = src.read(bufsize)
            if not buf:
                break
            dst.write(buf)


def _safe(o):
    if isinstance(o, dict):
        return {k: _safe(v) for k, v in o.items()}
    if isinstance(o, (list, tuple)):
        return [_safe(x) for x in o]
    try:
        json.dumps(o)
        return o
    except (TypeError, ValueError):
        return str(o)


import math  # for isfinite

def _strip_nonfinite(o):
    """Recursively replace NaN / ±Inf floats with None so the resulting
    object serializes to valid JSON (browsers reject the `NaN` token)."""
    if isinstance(o, float):
        return o if math.isfinite(o) else None
    if isinstance(o, dict):
        return {k: _strip_nonfinite(v) for k, v in o.items()}
    if isinstance(o, (list, tuple)):
        return [_strip_nonfinite(x) for x in o]
    return o


def _json_default(o):
    """Fallback for json.dumps default= — handles numpy + non-finite."""
    try:
        import numpy as _np
        if isinstance(o, _np.integer):
            return int(o)
        if isinstance(o, _np.floating):
            f = float(o)
            return f if math.isfinite(f) else None
        if isinstance(o, _np.ndarray):
            return _strip_nonfinite(o.tolist())
    except ImportError:
        pass
    return str(o)


class _Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    # stdlib default is 5. A zoom step opens up to 6 keep-alive connections and
    # a reload can briefly ask for more; a short accept backlog shows up as
    # connection-refused, not as slowness.
    request_queue_size = 128
    allow_reuse_address = True
    #: Set by POST /api/shutdown (the Close button), read by main().
    closed_from_app = False
    #: The account this server answers. See backend/connection_owner.py.
    owner_uid = None

    def server_activate(self):
        self.preview_tables = fileroot.PreviewTables()
        super().server_activate()
        from backend import connection_owner
        self.owner_uid = connection_owner.listener_owner(self.server_address)

    def finish_request(self, request, client_address):
        # On this connection's own thread, not in verify_request() on the one
        # thread that accepts: an exception there would stop the server, and a
        # slow lookup would hold up the next connection. Here an exception ends
        # this connection, unserved.
        from backend import connection_owner
        if connection_owner.admit(request, client_address, self.owner_uid):
            super().finish_request(request, client_address)


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8090

    root = fileroot.root()
    if root is not None and not os.path.isdir(root):
        print(f"PointillViz: {fileroot.ENV} is not a folder: {os.environ.get(fileroot.ENV)}")
        sys.exit(2)

    # PointillViz is a local app: it listens on loopback only, always. It
    # serves the user's datasets, installs and runs community tools, and its
    # Assistant runs commands as the user who started it, and there is no
    # authentication in this server to put in front of any of that. On a
    # remote machine or in a container, forward the port (VS Code, ssh -L);
    # a forwarded connection arrives on loopback too. Not configurable on
    # purpose: a flag to listen on the network would exist only to expose it.
    # Loopback is shared by every account on the computer, so each connection's
    # owner is checked as well: see backend/connection_owner.py.
    host = "127.0.0.1"

    # Where a tool server running as a child process calls back to. Set here
    # because only `main` knows the port. Loopback only, and it is handed to
    # that child and to nothing else.
    os.environ["POINTILLVIZ_INTERNAL_URL"] = f"http://127.0.0.1:{port}"

    # A community-tool install that the last server was stopped in the middle
    # of is undone before anything can list or run the half-installed tool.
    from backend import plugins
    try:
        for pid in plugins.recover_installs(log=lambda line: print(f"  {line}")):
            print(f"PointillViz: undid the unfinished install of {pid}")
    except Exception as exc:                                    # noqa: BLE001
        print(f"PointillViz: could not check for unfinished tool installs: {exc}")

    # Likewise a dataset rename it was stopped in the middle of: finished when
    # the folder already has the new name, undone otherwise, before anything can
    # list or open the dataset (backend/datasetrename.py).
    try:
        datasetrename.recover(DATASETS_DIR, log=lambda line: print(f"PointillViz: {line}"))
    except Exception as exc:                                    # noqa: BLE001
        print(f"PointillViz: could not check for an unfinished dataset rename: {exc}")
    # And the rest of a delete it was stopped in the middle of (_handle_delete_dataset).
    try:
        for nm in os.listdir(DATASETS_DIR):
            if nm.startswith(".deleting-"):
                _remove_doomed(os.path.join(DATASETS_DIR, nm))
    except OSError as exc:
        print(f"PointillViz: could not finish removing a deleted dataset: {exc}")

    from backend import spatialstore
    spatialstore.CACHE_DIR = os.path.join(UPLOADS_DIR, "spatialdata")
    spatialstore.sweep()

    with _Server((host, port), AtlasHandler) as httpd:
        print(f"PointillViz: serving http://localhost:{port}")
        print(f"  frontend: {FRONTEND_DIR}")
        print(f"  datasets: {DATASETS_DIR}")
        if root is not None:
            print(f"  files:    opened only inside {root} ({fileroot.ENV})")
        print("Ctrl+C to stop")
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            # Under `pixi run` one Ctrl+C arrives twice — from the terminal and
            # forwarded by pixi — and the copy would land mid-shutdown as a
            # second KeyboardInterrupt traceback. A copy within a second is
            # swallowed; a later press still ends a shutdown that is waiting on
            # a running computation, at once and quietly.
            first = time.monotonic()

            def _again(_signum, _frame):
                if time.monotonic() - first > 1.0:
                    # Its attach builds run in process groups of their own, which
                    # the terminal's Ctrl+C does not reach.
                    _kill_attach_processes()
                    _kill_example_processes()
                    os._exit(130)

            signal.signal(signal.SIGINT, _again)
            print("\nShutting down")
        else:
            # serve_forever() returns without an exception only when
            # shutdown() was called, which only POST /api/shutdown does.
            print("PointillViz: closed from the app" if httpd.closed_from_app
                  else "PointillViz: stopped")
        # No attach build outlives the server (after Close they are stopped already),
        # and no example conversion.
        _stop_attach_jobs()
        _kill_example_processes()


if __name__ == "__main__":
    main()
