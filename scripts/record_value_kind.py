"""Record what each converted dataset's gene matrix holds (meta.genes.values).

A dataset without the record has its values read as raw counts
(backend/expression.py values_of) — right for every matrix the converter stored
as integers, wrong for one that arrived already normalised or logged. This
script reads each dataset's stored matrix, decides what it holds, and writes
the record in place. Nothing is converted again.

    python scripts/record_value_kind.py DATASETS_ROOT              # dry run: a table
    python scripts/record_value_kind.py DATASETS_ROOT --apply      # write
    python scripts/record_value_kind.py DATASETS_ROOT --only NAME --apply

How a dataset's kind is decided:
  * a gene transform the import applied (meta.genes.transform, no in_file):
    its values are known, the record follows from it;
  * values stored as 16-bit integers (value_dtype u16): raw counts — the
    converter keeps u16 only when every value is an integer from 0 to 65,535;
  * otherwise every cell's totals and a sample of values are read off the
    stored matrix (expression.detect_dataset) and classified.

What is written, with --apply:
  meta.json          genes.values = {kind, target_sum?, log_base?, origin}
  and, for values normalised in the file (CP10K / CPM, logged or not, or the log
  of counts), the transform record every reader undoes them by
  (expression.transform_record, in_file: true) in meta.genes.transform and in
  gene_index.json's transform. Such a dataset's de_cache/ is moved aside, since
  what was cached there read the values as counts.

Before writing, meta.json (and gene_index.json when it changes) are copied to
DATASETS_ROOT.value_kind_backup/<time>/<dataset>/, beside the datasets folder
and never inside a dataset (an export or a rename would carry it along); pass
--backup-dir to put them elsewhere. A detection that is only a best guess (decimals
with no common per-cell total) is reported and NOT written unless
--accept-guesses is given: say what the matrix holds with --set NAME=KIND
instead (KIND as in the wizard: counts, cp10k:1e4, log1p_cp10k:1e4:e, scaled …).
A dataset that already has a record is left alone unless --redo.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from backend.expression import KINDS, detect_dataset, transform_record, values_of  # noqa: E402


def _indent_of(text: str):
    """The indentation json.dump wrote the file with (None for one line)."""
    lines = text.splitlines()
    if len(lines) < 2:
        return None
    second = lines[1]
    return len(second) - len(second.lstrip(" ")) or None


def _write_json(path: str, obj: dict, like: str) -> None:
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(obj, fh, indent=_indent_of(like), ensure_ascii=False)
        if like.endswith("\n"):
            fh.write("\n")
    os.replace(tmp, path)


def _parse_kind(spec: str) -> dict:
    """counts | scaled | cp10k:1e4 | log1p_cp10k:1e6:e | log1p_counts::2 …"""
    parts = spec.split(":")
    kind = parts[0]
    if kind not in KINDS:
        raise SystemExit(f"unknown kind {kind!r}: one of {', '.join(KINDS)}")
    out = {"kind": kind}
    if len(parts) > 1 and parts[1]:
        out["target_sum"] = float(parts[1])
    if len(parts) > 2 and parts[2]:
        out["log_base"] = 2 if parts[2] == "2" else "e"
    return out


def decide(dataset_dir: str, meta: dict) -> dict:
    """{values, confident, how} for one dataset."""
    g = meta.get("genes") or {}
    tr = g.get("transform") or {}
    if (tr.get("cp10k") or tr.get("log1p")) and not tr.get("in_file"):
        return {"values": values_of(meta), "confident": True, "how": "the import's own transform"}
    if (g.get("value_dtype") or "u16") == "u16":
        return {"values": {"kind": "counts", "origin": "file"}, "confident": True,
                "how": "stored as 16-bit integers"}
    found = detect_dataset(dataset_dir, meta)
    values = {k: found[k] for k in ("kind", "target_sum", "log_base") if k in found}
    values["origin"] = "file"
    ev = found.get("evidence") or {}
    how = f"read off the matrix (values {ev.get('min', 0):.3g} to {ev.get('max', 0):.3g}"
    if ev.get("cv"):
        how += ", per-cell totals CV " + ", ".join(f"{k} {v}" for k, v in ev["cv"].items() if v is not None)
    how += ")"
    return {"values": values, "confident": bool(found.get("confident")), "how": how}


def record(dataset_dir: str, meta_text: str, meta: dict, values: dict, backup: str) -> list[str]:
    """Write the record (backups first, into `backup`). Returns what was written.

    Values normalised in the file get the transform record (meta and gene
    index); a record that no longer says so (--redo, --set) loses the one an
    earlier run wrote. When the reading changes, de_cache/ is moved aside with
    the backups: what is cached there was computed on the old reading."""
    reading = lambda v: (v.get("kind"), v.get("target_sum"), v.get("log_base"))
    before = values_of(meta)
    os.makedirs(backup, exist_ok=True)
    shutil.copy2(os.path.join(dataset_dir, "meta.json"), os.path.join(backup, "meta.json"))
    wrote = ["meta.json"]
    g = meta["genes"]
    g["values"] = values
    old_tr = g.get("transform") or {}
    tr = transform_record(values) if values.get("origin") == "file" else None
    gi_tr = tr if tr else (None if old_tr.get("in_file") else False)   # False: leave as is
    if tr:
        g["transform"] = tr
    elif old_tr.get("in_file"):
        g.pop("transform", None)
    gi_path = os.path.join(dataset_dir, "gene_index.json")
    if gi_tr is not False and os.path.exists(gi_path):
        shutil.copy2(gi_path, os.path.join(backup, "gene_index.json"))
        with open(gi_path, encoding="utf-8") as fh:
            gi_text = fh.read()
        gi = json.loads(gi_text)
        if gi_tr:
            gi["transform"] = gi_tr
        else:
            gi.pop("transform", None)
        _write_json(gi_path, gi, gi_text)
        wrote.append("gene_index.json")
    if reading(values_of(meta)) != reading(before):
        cache = os.path.join(dataset_dir, "de_cache")
        if os.path.isdir(cache):
            shutil.move(cache, os.path.join(backup, "de_cache"))
            wrote.append("de_cache/ moved aside")
    _write_json(os.path.join(dataset_dir, "meta.json"), meta, meta_text)
    return wrote


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("root", help="the datasets directory (one sub-directory per dataset)")
    ap.add_argument("--apply", action="store_true", help="write the records (default: a dry run)")
    ap.add_argument("--only", nargs="*", default=None, help="these datasets only")
    ap.add_argument("--redo", action="store_true", help="decide again where a record exists")
    ap.add_argument("--accept-guesses", action="store_true", help="write best guesses too")
    ap.add_argument("--set", action="append", default=[], metavar="NAME=KIND",
                    help="say what a dataset holds instead of detecting it")
    ap.add_argument("--backup-dir", default=None,
                    help="where the copies go (default: DATASETS_ROOT.value_kind_backup/<time>)")
    args = ap.parse_args(argv)
    backup_root = args.backup_dir or os.path.join(
        os.path.abspath(args.root).rstrip(os.sep) + ".value_kind_backup", time.strftime("%Y%m%d-%H%M%S"))

    forced = {}
    for spec in args.set:
        name, _, kind = spec.partition("=")
        forced[name] = dict(_parse_kind(kind), origin="file")

    names = sorted(n for n in os.listdir(args.root)
                   if os.path.isfile(os.path.join(args.root, n, "meta.json")))
    if args.only:
        names = [n for n in names if n in set(args.only)]
    rows, guesses = [], []
    for name in names:
        d = os.path.join(args.root, name)
        with open(os.path.join(d, "meta.json"), encoding="utf-8") as fh:
            text = fh.read()
        meta = json.loads(text)
        g = meta.get("genes")
        if not g or not g.get("n_genes"):
            rows.append((name, "-", "no gene matrix", "skipped"))
            continue
        if g.get("values") and not args.redo and name not in forced:
            rows.append((name, g["values"].get("kind"), "already recorded", "left alone"))
            continue
        t0 = time.time()
        if name in forced:
            dec = {"values": forced[name], "confident": True, "how": "given with --set"}
        else:
            dec = decide(d, meta)
        v = dec["values"]
        kind = v["kind"] + (f" @{v['target_sum']:g}" if "target_sum" in v else "") \
            + (f" log{v['log_base']}" if "log_base" in v else "")
        how = f"{dec['how']}; {time.time() - t0:.1f} s"
        if not dec["confident"] and not args.accept_guesses:
            guesses.append(name)
            rows.append((name, kind, how, "BEST GUESS: not written (use --set or --accept-guesses)"))
            continue
        if args.apply:
            wrote = record(d, text, meta, v, os.path.join(backup_root, name))
            rows.append((name, kind, how, "wrote " + ", ".join(wrote)))
        else:
            rows.append((name, kind, how, "would write" + (" + transform" if transform_record(v) and v.get("origin") == "file" else "")))
    w = max([len(r[0]) for r in rows] + [7])
    for r in rows:
        print(f"{r[0]:<{w}}  {r[1]:<24}  {r[3]}\n{'':<{w}}  {r[2]}")
    if guesses:
        print(f"\n{len(guesses)} best guess(es) not written: {', '.join(guesses)}")
    if not args.apply:
        print("\nDry run: nothing was written. Add --apply to write.")
    elif any(r[3].startswith("wrote") for r in rows):
        print(f"\nBackups: {backup_root}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
