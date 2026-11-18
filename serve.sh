#!/usr/bin/env bash
# Launcher for the PointillViz server, for people who do not use pixi.
#
# With pixi, the whole setup is `pixi install`, then `pixi run serve` (see
# pixi.toml), which also lets community tools be installed into PointillViz's
# own environment. This script is the other way in: it runs the server on
# whatever Python you give it.
#
# Portable on purpose: no absolute paths, no conda assumptions. The same script
# runs from a copy of this folder on any machine, which is what makes the folder
# shareable — a recipient unpacks it and runs `bash serve.sh`.
#
# Interpreter: whatever `python3` resolves to, so activating an environment
# before running this is all it takes to choose one. To name an interpreter
# without activating anything:
#
#     PYTHON=/path/to/python ./serve.sh
#
# The tool store is online (the public pointillviz-registry), read by the
# server itself: there is no second process to start.
#
# The Assistant — Claude Code, ChatGPT Codex or Google Antigravity answering
# questions about the open dataset from inside the viewer — is always there. It
# runs commands as whoever started the server, which is one reason the server
# listens on 127.0.0.1 only: there is no authentication here to put in front of
# a shell.
#
# It needs one runtime installed and signed in, once, from its panel or in a
# terminal. The sign-in belongs to that CLI; this app never sees a password, key
# or token.
#
#     pip install claude-agent-sdk && claude auth login   # Claude Code
#     codex login                                         # ChatGPT Codex
#
# Then open the viewer and click Assistant, bottom right, or press Cmd/Ctrl+J.
# Startup prints which runtimes are installed and who is signed in to each.
# See ASSISTANT.md.

# Naming the interpreter explicitly sidesteps `conda activate`, whose
# deactivate hooks crash under `set -u` on some systems and silently leave you
# on a python without anndata.
set -eo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"

PY="${PYTHON:-}"
if [ -z "$PY" ]; then
  for candidate in python3 python; do
    if command -v "$candidate" >/dev/null 2>&1; then PY="$candidate"; break; fi
  done
fi

if [ -z "$PY" ]; then
  echo "Error: no python3 found on PATH." >&2
  echo "  Install Python 3.10+, or run:  PYTHON=/path/to/python ./serve.sh" >&2
  echo "  Or use pixi:  pixi install && pixi run serve" >&2
  exit 1
fi

# 3.10: the community-tool SDK (sdk/pointillviz_tool) needs it.
if ! "$PY" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' 2>/dev/null; then
  echo "Error: $PY reports $("$PY" -V 2>&1); PointillViz needs Python 3.10+." >&2
  echo "  Try:  PYTHON=/path/to/python3 ./serve.sh   or:  pixi run serve" >&2
  exit 1
fi

# Optional dependencies are REPORTED, never required. Serving already-converted
# datasets — the home page, every viewer tab, gene fetches, atlas shards — is
# pure stdlib over HTTP Range; the heavier libraries are imported lazily inside
# only the handlers that need them, so a missing one costs that one feature
# rather than the whole server. Blocking startup on anndata would make a
# viewer-only copy of this folder impossible to run at all.
missing_analysis=""
"$PY" -c 'import numpy, scipy' 2>/dev/null || missing_analysis="numpy scipy"
missing_ingest=""
"$PY" -c 'import anndata, h5py' 2>/dev/null || missing_ingest="anndata h5py"
# sklearn.cluster.HDBSCAN was added in scikit-learn 1.3, so the version is part
# of the check: an older scikit-learn imports fine and then fails only inside
# this one handler. Same policy as the two above — REPORTED, never required.
missing_communities=""
"$PY" -c 'import sys, sklearn
from sklearn.cluster import HDBSCAN
v = tuple(int(p) for p in sklearn.__version__.split(".")[:2])
sys.exit(0 if v >= (1, 3) else 1)' 2>/dev/null \
  || missing_communities="scikit-learn>=1.3"

PORT="${1:-8090}"

echo "PointillViz: $("$PY" -V 2>&1) — $(command -v "$PY" 2>/dev/null || echo "$PY")"
if [ -n "$missing_analysis" ]; then
  echo "  note: $missing_analysis not installed — lasso Region summary,"
  echo "        Colocalization, Depth from Surface and community tools will be"
  echo "        unavailable."
fi
if [ -n "$missing_ingest" ]; then
  echo "  note: $missing_ingest not installed — importing new .h5ad files"
  echo "        (the wizard and atlas import) will be unavailable."
fi
if [ -n "$missing_communities" ]; then
  echo "  note: $missing_communities not installed — the /api/communities"
  echo "        endpoint (HDBSCAN over a stored embedding) will be unavailable."
fi

exec "$PY" -m backend.serve "$PORT"
