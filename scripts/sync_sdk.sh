#!/usr/bin/env bash
# Copy the community-tool SDK from a pointillviz-registry checkout into sdk/.
#
#     scripts/sync_sdk.sh ../pointillviz-registry
#
# PointillViz runs every tool through this vendored copy (backend/__init__.py
# puts sdk/ on sys.path, and each tool's process gets it on PYTHONPATH), so it
# must be the registry's SDK exactly: change the SDK in the registry, then sync.
# The package is copied byte for byte, without bytecode or hidden files, and
# sdk/VERSION records the registry commit it came from.
set -euo pipefail

reg="${1:?usage: scripts/sync_sdk.sh <pointillviz-registry checkout>}"
src="$(cd "$reg" && pwd)/sdk/pointillviz_tool"
if [ ! -f "$src/__init__.py" ]; then
  echo "error: $src is not the SDK package" >&2
  exit 1
fi
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dest="$root/sdk/pointillviz_tool"

rm -rf "$dest"
mkdir -p "$dest"
# What git would list: no __pycache__, and no dot-files or dot-folders (an
# editor's swap file, or the placeholder NFS leaves for a deleted open file).
(cd "$src" && find . -type d \( -name __pycache__ -o -name '.?*' \) -prune \
                -o -type f ! -name '.*' -print) |
while IFS= read -r f; do
  mkdir -p "$dest/$(dirname "$f")"
  cp "$src/$f" "$dest/$f"
done

if commit="$(git -C "$reg" rev-parse HEAD 2>/dev/null)"; then
  if [ -n "$(git -C "$reg" status --porcelain -- sdk/pointillviz_tool)" ]; then
    commit="$commit with uncommitted changes, $(date -u +%Y-%m-%d)"
  fi
else
  commit="uncommitted $(date -u +%Y-%m-%d)"
fi
echo "$commit" > "$root/sdk/VERSION"
echo "sdk/pointillviz_tool <- $src ($commit)"
