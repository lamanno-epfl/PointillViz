"""Shared helpers of the example-dataset scripts (scripts/examples/<slug>.py).

Each script turns one example archive — downloaded from the PointillViz record
on Zenodo and extracted — into the dataset the app shows. A script is a module
the server imports (backend/examples.py) and a command:

    python scripts/examples/<slug>.py --source DIR [--out-root ROOT] [--name NAME]
    python scripts/examples/<slug>.py --source DIR --describe

Every script defines

    describe(source) -> {"kind": "flat" | "atlas", "h5ad": <path of the main
        .h5ad>, "schema": <the conversion schema>}
        What the conversion will read and build, without building it: the
        convert page draws its Wires board from it.

    run(source, out_root, *, name=None, unique_name=True, progress=None,
        manifest_lock=None, on_name=None) -> {"dataset": <name>, "out_dir": <path>,
        "result": <convert()/build_atlas()'s summary>}
        `progress(pct, message)` is convert()'s callback form, pct 0..100 over
        the whole script (use stage() to give each step its share);
        `manifest_lock` and `on_name` go to convert()/build_atlas() as given.

and ends with `if __name__ == "__main__": main(sys.modules[__name__])`.
"""

from __future__ import annotations

import argparse
import glob
import json
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)


def stage(progress, lo: float, hi: float):
    """A progress callback for one step of a script: the step's 0..100 mapped
    into lo..hi of the whole. None when there is no callback."""
    if progress is None:
        return None

    def cb(pct, msg=""):
        try:
            p = max(0.0, min(100.0, float(pct)))
        except (TypeError, ValueError):
            p = 0.0
        progress(lo + (hi - lo) * p / 100.0, msg)
    return cb


def find_one(source: str, pattern: str) -> str:
    """The one file under `source` matching `pattern` (recursive glob)."""
    hits = sorted(glob.glob(os.path.join(source, "**", pattern), recursive=True))
    if len(hits) != 1:
        raise FileNotFoundError(
            f"expected one {pattern!r} under {source}, found {len(hits)}"
            + (f": {', '.join(os.path.relpath(h, source) for h in hits[:5])}" if hits else ""))
    return hits[0]


def find_optional(source: str, pattern: str):
    """The one file matching `pattern` under `source`, or None when absent."""
    hits = sorted(glob.glob(os.path.join(source, "**", pattern), recursive=True))
    if len(hits) > 1:
        raise FileNotFoundError(f"expected at most one {pattern!r} under {source}, found {len(hits)}")
    return hits[0] if hits else None


def main(module) -> None:
    """The command line of a script module (see the module docstring)."""
    ap = argparse.ArgumentParser(description=(module.__doc__ or "").strip().splitlines()[0]
                                 if module.__doc__ else None)
    ap.add_argument("--source", required=True, help="the extracted example archive")
    ap.add_argument("--out-root", default=ROOT,
                    help="the app folder whose datasets/ receives the dataset (default: this checkout)")
    ap.add_argument("--name", default=None, help="the dataset's name (default: the script's)")
    ap.add_argument("--replace", action="store_true",
                    help="reuse the name if a dataset already has it (default: add _2, _3, ...)")
    ap.add_argument("--describe", action="store_true",
                    help="print what the conversion reads and builds, as JSON, and stop")
    args = ap.parse_args()
    if args.describe:
        print(json.dumps(module.describe(args.source), indent=1, default=str))
        return

    def progress(pct, msg=""):
        print(f"PVPROGRESS {float(pct):.1f} {msg}", flush=True)

    out = module.run(args.source, args.out_root, name=args.name,
                     unique_name=not args.replace, progress=progress)
    print("PVRESULT " + json.dumps(out, default=str), flush=True)
