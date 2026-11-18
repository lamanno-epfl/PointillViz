"""A shortcut to the tool SDK's command line: `python -m pointillviz_tool new`.

    python -m backend.plugin_scaffold <id> [--r] [-o DIR]

works from a checkout of PointillViz (the backend package puts its
vendored SDK on the path), and runs exactly that command: a working Python
(or, with --r, R) tool with its plugin.json, entry, pixi.toml and README.
"""

import sys

from pointillviz_tool.__main__ import main
from pointillviz_tool.scaffold import scaffold

if __name__ == "__main__":
    sys.exit(main(["new", *sys.argv[1:]]))
