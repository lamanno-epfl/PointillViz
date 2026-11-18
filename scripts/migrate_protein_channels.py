"""
Name an already-converted dataset's protein channels from its source .h5ad,
and label the matrix "Protein Channels".

    python scripts/migrate_protein_channels.py <datasets>/<name> <source.h5ad>
           [--key IFQUANT] [--label "Protein Channels"] [--manifest PATH]
           [--backup-dir DIR] [--apply] [--force]

Without --apply nothing is written: the checks run and the plan is printed.

A dataset converted without reading its stain panel shows its IFQUANT
channels as ch_0 … ch_19 under the name "IFQUANT"; the source file names them
in uns['IFQUANT_stainpanel'], one stain per column, and the order is per file.
This names such a dataset's channels the way backend/convert.py does, and says
what its matrix holds. Saying so is this script's own job, asked for by whoever
runs it on a dataset they know: convert has no rule that finds proteins by name.

  a. obsm_<key>_index.json "channels" = the source's names, by convert's own
     rule (backend.multiomics.obsm_feature_names), and only after every
     channel of obsm_<key>.bin has been matched value for value, cell for
     cell, to exactly one column of the source's obsm[key] — that column;
  b. meta.obsm_matrices[i].label = --label (DEFAULT_LABEL, "Protein Channels"),
     right after "name";
  c. "IFQUANT proteins" -> "protein channels" in meta.provenance.modality and
     meta.provenance.uns_scalars.modality;
  d. a dataset WITHOUT the matrix gets it: obsm_<key>.bin and its index
     written by convert's own writer (_write_obsm_matrix, raw values), a
     meta.obsm_matrices row, and has_obsm in the datasets manifest.

Cell order is proven before anything is named or added: cells.bin's x / y
must equal the source's obsm[meta.spatial.obsm_key] for every cell (NaN where
NaN), and every continuous field the source also holds must equal its obs
column. Only single-section, non-atlas datasets qualify (their cells.bin x / y
are the source coordinates, unshifted).

Idempotent: a second run finds nothing to do. Every file it changes is first
copied to the backup directory (default <dataset>/.backups/protein-channels-
<UTC time>/, with backup.json listing what each copy restores and which files
were created); nothing else is touched. JSON files are rewritten in the style
they were found in (indent, separators, ASCII escaping), so a diff shows only
the change.
"""

from __future__ import annotations

import argparse
import datetime as _dt
import json
import os
import re
import shutil
import sys
import tempfile

import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

from backend.convert import _safe_name, _write_obsm_matrix    # noqa: E402
from backend.multiomics import (UNS_NAME_SUFFIXES, declared_modalities,  # noqa: E402
                                obsm_feature_names)

DEFAULT_LABEL = "Protein Channels"
GENERIC_CHANNEL = re.compile(r"^ch_\d+$")
MODALITY_OLD, MODALITY_NEW = "IFQUANT proteins", "protein channels"


class MigrationError(RuntimeError):
    pass


# ---------------------------------------------------------------------------
# The source file, read element by element: obsm[key], the obsm used for
# coordinates, the uns name arrays and var's index. Never X, and never
# uns['spatial'] — a section's H&E image alone can be gigabytes.
# ---------------------------------------------------------------------------
def _read_elem():
    try:
        from anndata.io import read_elem
    except ImportError:                                      # anndata < 0.11
        from anndata.experimental import read_elem
    return read_elem


class Source:
    """The parts of an AnnData that convert's channel-name rule reads, so that
    multiomics.obsm_feature_names can run on it unchanged."""

    def __init__(self, path, key):
        import h5py
        read_elem = _read_elem()
        self.path = path
        self._f = h5py.File(path, "r")
        f = self._f
        if "obsm" not in f or key not in f["obsm"]:
            raise MigrationError(f"{path}: no obsm['{key}']")
        self.obsm = {key: read_elem(f["obsm"][key])}
        self.uns = {}
        for k in ["modalities"] + [f"{key}{s}" for s in UNS_NAME_SUFFIXES]:
            if "uns" in f and k in f["uns"]:
                self.uns[k] = read_elem(f["uns"][k])
        var_index = f["var"].attrs.get("_index", "_index")
        self.var_names = [v.decode() if isinstance(v, bytes) else str(v)
                          for v in f["var"][var_index][:]]
        self.n_vars = len(self.var_names)
        self.n_obs = int(self.obsm[key].shape[0])

    def obsm_array(self, k):
        return _read_elem()(self._f["obsm"][k])

    def obs_numeric(self, col):
        """obs[col] as float64, or None when absent / not numeric."""
        g = self._f["obs"]
        if col not in g or not hasattr(g[col], "dtype") or g[col].dtype.kind not in "biuf":
            return None
        return np.asarray(g[col][:], dtype=np.float64)

    def close(self):
        self._f.close()


# ---------------------------------------------------------------------------
# The converted dataset
# ---------------------------------------------------------------------------
_DTYPES = {"f32": "<f4", "u8": "u1", "u16": "<u2", "i32": "<i4", "u32": "<u4"}


def _cells_fields(ds, meta, names):
    """{field: values} for cells.bin fields, read through record_layout."""
    n, rs = int(meta["n_cells"]), int(meta["record_size"])
    raw = np.fromfile(os.path.join(ds, "cells.bin"), dtype=np.uint8)
    if raw.size < n * rs:
        raise MigrationError(f"cells.bin holds {raw.size} bytes, {n} x {rs} expected")
    rec = raw[:n * rs].reshape(n, rs)
    out = {}
    for c in meta["record_layout"]:
        if c["name"] not in names or c["dtype"] not in _DTYPES:
            continue
        dt = np.dtype(_DTYPES[c["dtype"]])
        o = int(c["offset"])
        out[c["name"]] = rec[:, o:o + dt.itemsize].copy().view(dt).ravel()
    return out


_JSON_STYLES = [dict(indent=1), dict(separators=(",", ":")), dict(indent=2), dict(),
                dict(indent=1, ensure_ascii=False), dict(separators=(",", ":"), ensure_ascii=False),
                dict(indent=2, ensure_ascii=False), dict(ensure_ascii=False)]


def _load_json(path):
    """(object, style, trailing newline) — the json.dumps arguments that give
    the file back byte for byte, so it can be rewritten in its own style."""
    text = open(path, encoding="utf-8").read()
    obj = json.loads(text)
    body = text[:-1] if text.endswith("\n") else text
    for style in _JSON_STYLES:
        if json.dumps(obj, **style) == body:
            return obj, style, text.endswith("\n")
    return obj, None, text.endswith("\n")


def _dump_json(path, obj, style, newline, fallback):
    s = json.dumps(obj, **(style or fallback)) + ("\n" if newline else "")
    tmp = f"{path}.tmp-{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(s)
    os.replace(tmp, path)


def _with_label(entry, label):
    """The meta.obsm_matrices row with `label` right after "name", the place
    convert's writer puts it."""
    out = {"name": entry["name"], "label": label}
    out.update({k: v for k, v in entry.items() if k not in ("name", "label")})
    return out


def _read_channel(bin_path, idx, c):
    off, ln = int(idx["offsets"][c]), int(idx["lengths"][c])
    with open(bin_path, "rb") as f:
        f.seek(off)
        return np.frombuffer(f.read(ln), dtype="<f4")


def _as_written(col, z_scored):
    """A source column as _write_obsm_matrix stores it (float32, z-scored
    when the index says so)."""
    col = np.asarray(col, dtype=np.float32)
    if z_scored:
        mu, sd = np.nanmean(col), np.nanstd(col)
        col = (col - mu) / (sd if sd else 1.0)
    return col.astype(np.float32, copy=False)


def _source_columns(mat):
    import scipy.sparse as sp
    if sp.issparse(mat):
        mat = mat.toarray()
    elif hasattr(mat, "iloc"):
        mat = mat.to_numpy(dtype=np.float64, na_value=np.nan)
    return np.asarray(mat)


# ---------------------------------------------------------------------------
def plan_and_apply(ds, src_path, key="IFQUANT", label=None, manifest=None,
                   backup_dir=None, apply=False, force=False, log=print):
    ds = os.path.abspath(ds)
    meta_path = os.path.join(ds, "meta.json")
    if not os.path.isfile(meta_path):
        raise MigrationError(f"{ds}: no meta.json")
    meta, meta_style, meta_nl = _load_json(meta_path)
    name = meta.get("name") or os.path.basename(ds)
    if meta.get("atlas"):
        raise MigrationError(f"{name} is an atlas: its cells are shards, not one source file")
    secs = meta.get("sections") or []
    if len(secs) != 1 or any(float(s.get(k) or 0) for s in secs for k in ("offset_x", "offset_y")):
        raise MigrationError(f"{name} has {len(secs)} sections; only a single unshifted "
                             "section has the source coordinates in cells.bin")
    label = DEFAULT_LABEL if label is None else (label.strip() or None)
    manifest = manifest or os.path.join(os.path.dirname(ds), "manifest.json")
    safe = _safe_name(key)
    idx_path = os.path.join(ds, f"obsm_{safe}_index.json")
    bin_path = os.path.join(ds, f"obsm_{safe}.bin")

    src = Source(src_path, key)
    try:
        # ---- 1. the source names the channels -----------------------------
        decl = next((d for d in declared_modalities(src.uns) if d["source"] == f"obsm/{key}"), None)
        names, names_src = obsm_feature_names(src, key, decl)
        if not names or not str(names_src).startswith("uns."):
            raise MigrationError(f"{src_path}: obsm['{key}'] has no channel names in uns "
                                 f"({', '.join(key + s for s in UNS_NAME_SUFFIXES)})")
        n_ch = len(names)
        log(f"source: obsm['{key}'] {src.n_obs} x {n_ch}, names from {names_src}: {', '.join(names)}")

        # ---- 2. the cells are the source's cells, in its order ------------
        n = int(meta["n_cells"])
        if src.n_obs != n:
            raise MigrationError(f"{name} has {n} cells, the source {src.n_obs}")
        sk = (meta.get("spatial") or {}).get("obsm_key")
        if (meta.get("spatial") or {}).get("mode") not in ("2d", "3d") or not sk:
            raise MigrationError(f"{name} has no spatial obsm key to align cells by")
        coords = np.asarray(src.obsm_array(sk), dtype=np.float32)
        conts = [c for c in (meta.get("extra_continuous") or []) if c.get("source_obs")]
        fields = _cells_fields(ds, meta, {"x", "y"} | {c["name"] for c in conts})
        for axis, fld in enumerate(("x", "y")):
            if not np.array_equal(fields[fld], coords[:, axis], equal_nan=True):
                bad = int(np.sum(~((fields[fld] == coords[:, axis])
                                   | (np.isnan(fields[fld]) & np.isnan(coords[:, axis])))))
                raise MigrationError(f"cells.bin {fld} differs from obsm['{sk}'][:, {axis}] "
                                     f"in {bad} of {n} cells: not the source's cell order")
        n_nan = int((~np.isfinite(coords[:, :2])).any(axis=1).sum())
        checked = []
        for c in conts:
            v = src.obs_numeric(c["source_obs"])
            if v is None or c["name"] not in fields:
                continue
            if not np.array_equal(fields[c["name"]], v.astype(np.float32), equal_nan=True):
                raise MigrationError(f"cells.bin {c['name']} differs from obs['{c['source_obs']}']")
            checked.append(c["source_obs"])
        log(f"cells: x / y equal obsm['{sk}'] for all {n} cells ({n_nan} NaN in both)"
            + (f"; equal too: obs {', '.join(checked)}" if checked else ""))

        mat = _source_columns(src.obsm[key])
        plan = []                      # (description, kind, payload)
        mats = meta.get("obsm_matrices") or []
        row = next((m for m in mats if isinstance(m, dict) and m.get("name") == key), None)
        have_files = os.path.isfile(idx_path) and os.path.isfile(bin_path)
        if row is not None and not have_files:
            raise MigrationError(f"meta.json lists '{key}' but obsm_{safe}.bin or its index is missing")
        adopt = None                   # files from an interrupted run, not yet in meta

        # ---- 3a. an existing matrix: prove the channel order, then name -----
        if have_files:
            idx, idx_style, idx_nl = _load_json(idx_path)
            if int(idx["n_cells"]) != n or int(idx["n_channels"]) != n_ch:
                raise MigrationError(f"obsm_{safe}_index.json is {idx['n_cells']} x "
                                     f"{idx['n_channels']}, the source {n} x {n_ch}")
            z = bool(idx.get("z_scored"))
            written = [_as_written(mat[:, j], z) for j in range(n_ch)]
            for c in range(n_ch):
                col = _read_channel(bin_path, idx, c)
                if z:
                    hits = [j for j in range(n_ch)
                            if np.allclose(col, written[j], rtol=0, atol=1e-4, equal_nan=True)]
                else:
                    hits = [j for j in range(n_ch) if np.array_equal(col, written[j], equal_nan=True)]
                if hits != [c]:
                    raise MigrationError(f"obsm_{safe}.bin channel {c} ({idx['channels'][c]}) "
                                         f"matches source column(s) {hits}, not exactly [{c}]: "
                                         "the order is not the source's, nothing is named")
            log(f"channels: each of the {n_ch} channels of obsm_{safe}.bin equals source column "
                f"c and no other, value for value over all {n} cells"
                + (" (z-scored)" if z else ""))
            cur = list(idx.get("channels") or [])
            if cur != names:
                if not force and not all(GENERIC_CHANNEL.match(str(c)) for c in cur):
                    raise MigrationError(f"obsm_{safe}_index.json already names its channels "
                                         f"({', '.join(map(str, cur))}); --force replaces them")
                new_idx = dict(idx, channels=names)
                plan.append((f"obsm_{safe}_index.json: channels {cur[0]} … {cur[-1]} -> "
                             f"{names[0]} … {names[-1]}", "json",
                             (idx_path, new_idx, idx_style, idx_nl, dict(separators=(",", ":")))))
            if row is None:
                adopt = {"name": key, **({"label": label} if label else {}),
                         "n_channels": n_ch, "file_size": int(os.path.getsize(bin_path))}
        # ---- 3b. no matrix yet: write it with convert's writer --------------
        else:
            for p in (bin_path, idx_path):
                if os.path.exists(p):
                    raise MigrationError(f"{p} exists without its pair and without a meta.json row")
            plan.append((f"obsm_{safe}.bin + obsm_{safe}_index.json: {n} x {n_ch} f32, raw values, "
                         "written by backend.convert._write_obsm_matrix", "obsm", None))

        # ---- 4. meta.json: the label, the modality wording, a new row -------
        new_meta = json.loads(json.dumps(meta))
        changes = []
        if row is None:
            changes.append(f"obsm_matrices += {key!r}" + (f" ({label})" if label else ""))
            new_meta["obsm_matrices"] = list(new_meta.get("obsm_matrices") or []) + ([adopt] if adopt else [])
        elif label and row.get("label") != label:
            new_meta["obsm_matrices"] = [_with_label(m, label) if isinstance(m, dict) and m.get("name") == key
                                         else m for m in new_meta["obsm_matrices"]]
            changes.append(f"obsm_matrices[{key!r}].label = {label!r}")
        prov = new_meta.get("provenance") or {}
        for where, holder in (("provenance.modality", prov),
                              ("provenance.uns_scalars.modality", prov.get("uns_scalars") or {})):
            v = holder.get("modality")
            if isinstance(v, str) and MODALITY_OLD in v:
                holder["modality"] = v.replace(MODALITY_OLD, MODALITY_NEW)
                changes.append(f"{where}: {v!r} -> {holder['modality']!r}")
        if changes:
            plan.append(("meta.json: " + "; ".join(changes), "meta", None))

        # ---- 5. the manifest: has_obsm, which a new matrix makes true -------
        man = None
        if os.path.isfile(manifest):
            man, man_style, man_nl = _load_json(manifest)
            entry = next((e for e in man.get("datasets", []) if e.get("name") == name), None)
            if entry is not None and entry.get("has_obsm") is not True:
                plan.append((f"{os.path.basename(manifest)}: {name}.has_obsm -> true", "manifest", None))
            else:
                man = None

        if not plan:
            log("nothing to do: already migrated")
            return {"changed": [], "created": [], "backup_dir": None}
        log("plan:")
        for desc, _, _ in plan:
            log(f"  - {desc}")
        if not apply:
            log("dry run: pass --apply to write")
            return {"changed": [], "created": [], "backup_dir": None, "plan": [d for d, _, _ in plan]}

        # ---- 6. back up, then write ----------------------------------------
        stamp = _dt.datetime.now(_dt.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        backup_dir = os.path.abspath(backup_dir or os.path.join(ds, ".backups", f"protein-channels-{stamp}"))
        os.makedirs(backup_dir, exist_ok=False)
        to_change = [meta_path] if any(k == "meta" for _, k, _ in plan) else []
        to_change += [p[0] for _, k, p in plan if k == "json"]
        if man is not None:
            to_change.append(manifest)
        record = {"script": "scripts/migrate_protein_channels.py", "at": stamp,
                  "dataset": ds, "source_h5ad": os.path.abspath(src_path), "key": key,
                  "plan": [d for d, _, _ in plan], "restores": {}, "created": [],
                  "complete": False}
        for p in to_change:
            dst = os.path.join(backup_dir, os.path.basename(p))
            if os.path.exists(dst):                       # manifest.json vs a dataset file
                dst = os.path.join(backup_dir, f"datasets-{os.path.basename(p)}")
            shutil.copy2(p, dst)
            record["restores"][dst] = p
        record_path = os.path.join(backup_dir, "backup.json")
        with open(record_path, "w") as f:                  # before anything is written
            json.dump(record, f, indent=1)
        created = []
        if any(k == "obsm" for _, k, _ in plan):
            tmp = tempfile.mkdtemp(prefix=".obsm-", dir=ds)
            try:
                summary = _write_obsm_matrix(mat, names, tmp, name=key, z_score=False, label=label)
                idx_new = json.load(open(os.path.join(tmp, f"obsm_{safe}_index.json")))
                for c in range(n_ch):                      # read back what was written
                    if not np.array_equal(_read_channel(os.path.join(tmp, f"obsm_{safe}.bin"), idx_new, c),
                                          _as_written(mat[:, c], False), equal_nan=True):
                        raise MigrationError(f"written channel {c} does not read back")
                for fn in (f"obsm_{safe}.bin", f"obsm_{safe}_index.json"):
                    os.replace(os.path.join(tmp, fn), os.path.join(ds, fn))
                    created.append(os.path.join(ds, fn))
            finally:
                shutil.rmtree(tmp, ignore_errors=True)
            new_meta["obsm_matrices"] = list(new_meta.get("obsm_matrices") or []) + [summary]
        for _, k, p in plan:
            if k == "json":
                path, obj, style, nl, fallback = p
                _dump_json(path, obj, style, nl, fallback)
        if any(k == "meta" for _, k, _ in plan):
            _dump_json(meta_path, new_meta, meta_style, meta_nl, dict(indent=1))
        if man is not None:
            for e in man.get("datasets", []):
                if e.get("name") == name:
                    e["has_obsm"] = True
            _dump_json(manifest, man, man_style, man_nl, dict(indent=1))
        record.update(created=created, complete=True)
        with open(record_path, "w") as f:
            json.dump(record, f, indent=1)
        log(f"written; backups and backup.json in {backup_dir}")
        return {"changed": to_change, "created": created, "backup_dir": backup_dir}
    finally:
        src.close()


def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0].strip(),
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("dataset", help="the converted dataset's folder (datasets/<name>)")
    p.add_argument("source", help="the .h5ad it was converted from (or one with the same cells)")
    p.add_argument("--key", default="IFQUANT", help="the obsm key (default IFQUANT)")
    p.add_argument("--label", default=None,
                   help=f"display label (default {DEFAULT_LABEL!r}; '' for none)")
    p.add_argument("--manifest", default=None,
                   help="datasets manifest to update when the matrix is added "
                        "(default <dataset>/../manifest.json)")
    p.add_argument("--backup-dir", default=None,
                   help="where copies of changed files go (default <dataset>/.backups/protein-channels-<time>)")
    p.add_argument("--apply", action="store_true", help="write (default: check and print the plan)")
    p.add_argument("--force", action="store_true",
                   help="replace channel names that are not the generic ch_i")
    a = p.parse_args(argv)
    try:
        plan_and_apply(a.dataset, a.source, key=a.key, label=a.label, manifest=a.manifest,
                       backup_dir=a.backup_dir, apply=a.apply, force=a.force)
    except MigrationError as e:
        print(f"refused: {e}", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
